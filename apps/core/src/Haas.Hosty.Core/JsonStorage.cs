using Haas.Hosty.Launch;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization.Metadata;

namespace Haas.Hosty.Core;

// Identity of one on-disk document version, used by stores that cache their parsed state: a stamp
// mismatch means the file changed behind the cache (an out-of-band edit, another store instance) and
// the cached copy must be re-read. Writes inside the process refresh caches directly; the stamp is
// the guard for the writers the process cannot see.
internal readonly record struct FileStamp(bool Exists, DateTime LastWriteTimeUtc, long Length)
{
    public static FileStamp Read(string path)
    {
        var info = new FileInfo(path);
        return info.Exists ? new FileStamp(true, info.LastWriteTimeUtc, info.Length) : default;
    }
}

internal static class JsonStorage
{
    public static readonly JsonSerializerOptions Options = new(JsonSerializerDefaults.Web)
    {
        WriteIndented = true,
        TypeInfoResolver = CoreJsonSerializerContext.Default,
    };

    // AOT-safe JsonTypeInfo lookup: resolves through the source-generated context configured on
    // Options. Throws NotSupportedException at runtime for a type missing from the context, which
    // is the same fail-fast behavior Native AOT enforces.
    private static JsonTypeInfo<T> TypeInfo<T>()
        => Options.GetTypeInfo(typeof(T)) as JsonTypeInfo<T>
            ?? throw new NotSupportedException(
                $"Type '{typeof(T).FullName}' is not registered in {nameof(CoreJsonSerializerContext)}.");

    public static Task<T?> ReadAsync<T>(string path, CancellationToken cancellationToken = default)
        => ReadAsync(path, TypeInfo<T>(), cancellationToken);

    internal static async Task<T?> ReadAsync<T>(string path, JsonTypeInfo<T> type, CancellationToken cancellationToken = default)
    {
        try
        {
            // Keep a stable snapshot without blocking a concurrent atomic replacement on Windows.
            await using var stream = new FileStream(path, FileMode.Open, FileAccess.Read,
                FileShare.ReadWrite | FileShare.Delete, 4096, FileOptions.Asynchronous);
            return await JsonSerializer.DeserializeAsync(stream, type, cancellationToken);
        }
        catch (FileNotFoundException)
        {
            return default;
        }
        catch (DirectoryNotFoundException)
        {
            return default;
        }
    }

    // Atomically writes already-serialized text (JSON, YAML, …) via temp+rename, so a crash mid-write
    // can never leave a half-written file that bricks a later read. Same durability contract as
    // WriteAsync<T> but for content the caller has already rendered to a string.
    public static async Task WriteTextAsync(string path, string content, CancellationToken cancellationToken = default)
    {
        var directory = Path.GetDirectoryName(path);
        if (!string.IsNullOrWhiteSpace(directory))
        {
            Directory.CreateDirectory(directory);
        }

        var tempPath = $"{path}.{Guid.NewGuid():N}.tmp";
        try
        {
            await File.WriteAllTextAsync(tempPath, content, new UTF8Encoding(encoderShouldEmitUTF8Identifier: false), cancellationToken);
        }
        catch
        {
            try
            {
                File.Delete(tempPath);
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                // Best-effort cleanup of the abandoned temp file.
            }

            throw;
        }

        CoreLaunchFiles.PublishTemporaryFile(tempPath, path);
    }

    public static Task WriteAsync<T>(string path, T value, CancellationToken cancellationToken = default)
        => WriteAsync(path, value, restrictToOwner: false, cancellationToken);

    // Owner-only file inside an ordinary directory. Distinct from restrictToOwner, which also locks
    // the containing directory: app state lives at apps/<id>/state.json, next to the bind-mounted
    // data/ that a container running as another uid must still traverse. The secret is in the file,
    // not the directory listing, so restricting the file is the part that matters.
    public static Task WriteOwnerFileAsync<T>(string path, T value, CancellationToken cancellationToken = default)
        => WriteCoreAsync(path, value, restrictFile: true, restrictDirectory: false, cancellationToken);

    internal static Task WriteDurablePrivateAsync<T>(string file, T journal, CancellationToken ct)
        => WriteDurableAsync(file, (stream, token) => JsonSerializer.SerializeAsync(stream, journal, CoreJson.TypeInfo<T>(), token),
            restrictFile: true, restrictDirectory: true, ct);

    internal static Task WriteDurableOwnerFileAsync<T>(string file, T value, CancellationToken ct)
        => WriteDurableAsync(file, (stream, token) => JsonSerializer.SerializeAsync(stream, value, CoreJson.TypeInfo<T>(), token),
            restrictFile: true, restrictDirectory: false, ct);

    internal static Task WriteDurableTextAsync(string file, string content, CancellationToken ct)
        => WriteDurableAsync(file, (stream, token) => stream.WriteAsync(Encoding.UTF8.GetBytes(content), token).AsTask(),
            restrictFile: false, restrictDirectory: false, ct);

    private static async Task WriteDurableAsync(string file, Func<FileStream, CancellationToken, Task> write,
        bool restrictFile, bool restrictDirectory, CancellationToken ct)
    {
        var directory = Path.GetDirectoryName(file)!;
        if (restrictDirectory) SecureFileSystem.EnsurePrivateDirectory(directory);
        else Directory.CreateDirectory(directory);
        var temp = file + "." + Guid.NewGuid().ToString("N") + ".tmp";
        var publishing = false;
        try
        {
            await using (var output = restrictFile
                ? SecureFileSystem.CreatePrivateFile(temp, FileMode.CreateNew)
                : new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            {
                await write(output, ct);
                output.Flush(flushToDisk: true);
            }
            publishing = true;
            CoreLaunchFiles.PublishTemporaryFile(temp, file);
            StorageFileSystem.FlushMigrationDirectory(directory);
        }
        finally { if (!publishing) File.Delete(temp); }
    }

    public static Task WriteAsync<T>(string path, T value, bool restrictToOwner, CancellationToken cancellationToken = default)
        => WriteCoreAsync(path, value, restrictFile: restrictToOwner, restrictDirectory: restrictToOwner, cancellationToken);

    private static async Task WriteCoreAsync<T>(string path, T value, bool restrictFile, bool restrictDirectory, CancellationToken cancellationToken)
    {
        var directory = Path.GetDirectoryName(path);
        if (!string.IsNullOrWhiteSpace(directory))
        {
            if (restrictDirectory)
            {
                SecureFileSystem.EnsurePrivateDirectory(directory);
            }
            else
            {
                Directory.CreateDirectory(directory);
            }
        }

        var tempPath = $"{path}.{Guid.NewGuid():N}.tmp";
        try
        {
            await using (var stream = restrictFile
                ? SecureFileSystem.CreatePrivateFile(tempPath, FileMode.CreateNew)
                : File.Create(tempPath))
            {
                await JsonSerializer.SerializeAsync(stream, value, TypeInfo<T>(), cancellationToken);
                await stream.FlushAsync(cancellationToken);
            }

        }
        catch
        {
            try
            {
                File.Delete(tempPath);
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                // Best-effort cleanup of the abandoned temp file.
            }

            throw;
        }

        CoreLaunchFiles.PublishTemporaryFile(tempPath, path);
    }
}
