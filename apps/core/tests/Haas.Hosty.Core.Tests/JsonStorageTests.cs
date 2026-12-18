using System.Globalization;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.Json.Serialization.Metadata;
using Haas.Hosty.Core;

namespace Haas.Hosty.Core.Tests;

public sealed class JsonStorageTests
{
    [Fact]
    public async Task WriteAsync_ConcurrentWritersPublishAValidDocument()
    {
        var root = Path.Combine(Path.GetTempPath(), $"hosty-core-json-tests-{Guid.NewGuid():N}");
        var path = Path.Combine(root, "state.json");

        await Task.WhenAll(Enumerable.Range(0, 32)
            .Select(index => JsonStorage.WriteAsync(path, CreateSampleRecord(index, new string('x', 4096)))));

        var document = await JsonStorage.ReadAsync<AuditRecord>(path);
        Assert.NotNull(document);
        Assert.InRange(int.Parse(document.Action, CultureInfo.InvariantCulture), 0, 31);
        Assert.Equal(4096, document.Details["payload"].Length);
        Assert.Empty(Directory.EnumerateFiles(root, "*.tmp"));
    }

    [Fact]
    public async Task OpenDuringOwnerFileReplacementNeverLosesAnExistingRecord()
    {
        var root = Directory.CreateTempSubdirectory("hosty-json-read-").FullName;
        var path = Path.Combine(root, "admission.json");
        await JsonStorage.WriteOwnerFileAsync(path, CreateSampleRecord(0, "0"));
        var start = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        async Task Publish()
        {
            await start.Task;
            for (var i = 1; i <= 32; i++)
                await JsonStorage.WriteOwnerFileAsync(path, CreateSampleRecord(i, i.ToString(CultureInfo.InvariantCulture)));
        }
        async Task Read()
        {
            await start.Task;
            for (var i = 0; i < 96; i++)
            {
                var snapshot = await JsonStorage.ReadAsync<AuditRecord>(path);
                Assert.NotNull(snapshot);
                Assert.Equal(snapshot.Action, snapshot.Details["payload"]);
            }
        }
        var concurrent = Task.WhenAll(Publish(), Read(), Read());
        start.SetResult();
        await concurrent;
        Assert.Equal("32", (await JsonStorage.ReadAsync<AuditRecord>(path))!.Action);
        File.Delete(path);
        Assert.Null(await JsonStorage.ReadAsync<AuditRecord>(path));
        Directory.Delete(root);
    }

    [Fact]
    public async Task WriteAsync_RemovesTempFileWhenSerializationFails()
    {
        var root = Path.Combine(Path.GetTempPath(), $"hosty-core-json-tests-{Guid.NewGuid():N}");
        var path = Path.Combine(root, "state.json");

        await Assert.ThrowsAnyAsync<Exception>(() => JsonStorage.WriteAsync(path, new ThrowingDocument()));

        Assert.False(File.Exists(path));
        Assert.Empty(Directory.EnumerateFiles(root, "*.tmp"));
    }

    [Fact]
    public async Task WriteAsync_RestrictToOwnerLimitsFileAndDirectoryModes()
    {
        if (OperatingSystem.IsWindows())
        {
            return;
        }

        var root = Path.Combine(Path.GetTempPath(), $"hosty-core-json-tests-{Guid.NewGuid():N}");
        var path = Path.Combine(root, "auth", "state.json");

        await JsonStorage.WriteAsync(path, CreateSampleRecord(1, "secret"), restrictToOwner: true);

        Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite, File.GetUnixFileMode(path));
        Assert.Equal(
            UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute,
            File.GetUnixFileMode(Path.Combine(root, "auth")));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task WriteOwnerFileAsync_RestrictsTheFileButLeavesTheDirectoryTraversable(bool durable)
    {
        if (OperatingSystem.IsWindows())
        {
            return;
        }

        // App state sits next to the bind-mounted data/ directory, so locking the containing
        // directory would cut off a container running as another uid.
        var root = Path.Combine(Path.GetTempPath(), $"hosty-core-json-tests-{Guid.NewGuid():N}");
        var directory = Path.Combine(root, "com.example.notes");
        var path = Path.Combine(directory, "state.json");

        // Compared against a plainly created sibling rather than a literal mode, so the assertion
        // holds whatever umask the test host runs under.
        var reference = Path.Combine(root, "reference");
        Directory.CreateDirectory(reference);

        if (durable) await JsonStorage.WriteDurableOwnerFileAsync(path, CreateSampleRecord(1, "secret"), default);
        else await JsonStorage.WriteOwnerFileAsync(path, CreateSampleRecord(1, "secret"));

        Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite, File.GetUnixFileMode(path));
        Assert.Equal(File.GetUnixFileMode(reference), File.GetUnixFileMode(directory));
    }

    [Theory]
    [InlineData("typed")]
    [InlineData("owner-only")]
    [InlineData("text")]
    public async Task ConcurrentReader_AllowsReplacementAndKeepsItsOriginalSnapshot(string writer)
    {
        var root = Directory.CreateTempSubdirectory("hosty-json-sharing-").FullName;
        var path = Path.Combine(root, "state.json");
        var previous = CreateSampleRecord(1, "previous");
        var next = CreateSampleRecord(2, "next");
        var reading = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        using var release = new ManualResetEventSlim();
        var type = JsonMetadataServices.CreateValueInfo<AuditRecord>(
            new JsonSerializerOptions { TypeInfoResolver = CoreJsonSerializerContext.Default },
            new PausedReader(reading, release));
        await JsonStorage.WriteAsync(path, previous);
        var reader = Task.Run(() => JsonStorage.ReadAsync(path, type));
        try
        {
            var started = await Task.WhenAny(reading.Task, reader).WaitAsync(TimeSpan.FromSeconds(10));
            if (started == reader)
            {
                await reader;
                Assert.Fail("The reader completed before the converter held its file snapshot.");
            }
            await WriteUsingAsync(writer, path, next).WaitAsync(TimeSpan.FromSeconds(5));
            Assert.Equal("next", (await JsonStorage.ReadAsync<AuditRecord>(path))!.Details["payload"]);
            Assert.Equal(new[] { path }, Directory.EnumerateFiles(root));
        }
        finally
        {
            release.Set();
            try
            {
                Assert.Equal("previous", (await reader.WaitAsync(TimeSpan.FromSeconds(5)))!.Details["payload"]);
            }
            finally { Directory.Delete(root, true); }
        }
    }

    [Theory]
    [InlineData("typed")]
    [InlineData("owner-only")]
    [InlineData("text")]
    public async Task WindowsReadOnlyDestination_PreservesOriginalAndCleansTemporaryFile(string writer)
    {
        if (!OperatingSystem.IsWindows()) return;
        var root = Directory.CreateTempSubdirectory("hosty-json-readonly-").FullName;
        var path = Path.Combine(root, "state.json");
        try
        {
            await JsonStorage.WriteAsync(path, CreateSampleRecord(1, "previous"));
            File.SetAttributes(path, FileAttributes.ReadOnly);
            await Assert.ThrowsAsync<UnauthorizedAccessException>(() => WriteUsingAsync(writer, path, CreateSampleRecord(2, "next")));
            Assert.Equal("previous", (await JsonStorage.ReadAsync<AuditRecord>(path))!.Details["payload"]);
            Assert.Equal(new[] { path }, Directory.EnumerateFiles(root));
        }
        finally
        {
            File.SetAttributes(path, FileAttributes.Normal);
            Directory.Delete(root, true);
        }
    }

    private static Task WriteUsingAsync(string writer, string path, AuditRecord record) => writer switch
    {
        "typed" => JsonStorage.WriteAsync(path, record),
        "owner-only" => JsonStorage.WriteAsync(path, record, restrictToOwner: true),
        "text" => JsonStorage.WriteTextAsync(path, JsonSerializer.Serialize(record, CoreJsonSerializerContext.Default.AuditRecord)),
        _ => throw new ArgumentOutOfRangeException(nameof(writer)),
    };

    private sealed class PausedReader(TaskCompletionSource reading, ManualResetEventSlim release) : JsonConverter<AuditRecord>
    {
        public override AuditRecord? Read(ref Utf8JsonReader reader, Type typeToConvert, JsonSerializerOptions options)
        {
            reading.TrySetResult();
            if (!release.Wait(TimeSpan.FromSeconds(10))) throw new TimeoutException("The test did not release the JSON reader.");
            return JsonSerializer.Deserialize(ref reader, CoreJsonSerializerContext.Default.AuditRecord);
        }
        public override void Write(Utf8JsonWriter writer, AuditRecord value, JsonSerializerOptions options) => throw new NotSupportedException();
    }

    // Uses a production storage type registered in CoreJsonSerializerContext so the storage
    // round-trip exercises the same source-generated path that Native AOT requires.
    private static AuditRecord CreateSampleRecord(int index, string payload) => new(
        Id: $"audit_{index.ToString(CultureInfo.InvariantCulture)}",
        Action: index.ToString(CultureInfo.InvariantCulture),
        ResourceType: "test",
        ResourceId: null,
        Outcome: "ok",
        ActorUserId: null,
        CreatedAt: DateTimeOffset.UnixEpoch,
        Details: new Dictionary<string, string> { ["payload"] = payload });

    private sealed class ThrowingDocument
    {
        public string Value => throw new InvalidOperationException("Serialization failure.");
    }
}
