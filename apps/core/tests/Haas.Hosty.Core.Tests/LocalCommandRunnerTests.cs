using Haas.Hosty.Launch;

namespace Haas.Hosty.Core.Tests;

public sealed class LocalCommandRunnerTests : IDisposable
{
    private readonly string root = Directory.CreateTempSubdirectory("hosty-runner-output-").FullName;

    [Fact]
    public void NativeRunnerCopiesOnlyTheExecutable()
    {
        var source = Directory.CreateDirectory(Path.Combine(root, "core", "bin")).FullName;
        var executable = Path.Combine(source, "hosty-core");
        File.WriteAllText(executable, "selected runner");
        File.WriteAllText(executable + "." + Guid.NewGuid().ToString("N") + ".previous", "rollback bytes");

        var prepared = LocalCommandRunner.Prepare(root, executable, publishedNativeExecutable: true);

        Assert.Equal("selected runner", File.ReadAllText(prepared.Executable!));
        Assert.Equal(prepared.Executable, Assert.Single(Directory.GetFileSystemEntries(Path.GetDirectoryName(prepared.Executable!)!)));
        Assert.True(File.Exists(Path.Combine(prepared.Generation, CoreBuildRetention.Marker)));
    }

    [Fact]
    public void ManagedRunnerKeepsTheAdjacentDependencyClosure()
    {
        var source = Directory.CreateDirectory(Path.Combine(root, "managed-output")).FullName;
        var executable = Path.Combine(source, "hosty-core");
        File.WriteAllText(executable, "apphost");
        File.WriteAllText(Path.Combine(source, "hosty-core.runtimeconfig.json"), "{}");
        var dependency = Directory.CreateDirectory(Path.Combine(source, "runtimes", "native")).FullName;
        File.WriteAllText(Path.Combine(dependency, "library"), "dependency");

        var prepared = LocalCommandRunner.Prepare(root, executable, publishedNativeExecutable: false);

        var output = Path.GetDirectoryName(prepared.Executable!)!;
        Assert.True(File.Exists(Path.Combine(output, "hosty-core.runtimeconfig.json")));
        Assert.Equal("dependency", File.ReadAllText(Path.Combine(output, "runtimes", "native", "library")));
    }

    [Fact]
    public void FailedRunnerPreparationDoesNotPublishAnIncompleteGeneration()
    {
        var source = Directory.CreateDirectory(Path.Combine(root, "core", "bin")).FullName;
        var executable = Path.Combine(source, "missing");

        Assert.Throws<FileNotFoundException>(() => LocalCommandRunner.Prepare(root, executable, publishedNativeExecutable: true));

        Assert.Empty(Directory.EnumerateFileSystemEntries(Path.Combine(root, "core", "builds")));
        File.WriteAllText(executable, "recovered runner");
        var prepared = LocalCommandRunner.Prepare(root, executable, publishedNativeExecutable: true);
        Assert.Equal("recovered runner", File.ReadAllText(prepared.Executable!));
    }

    public void Dispose() => Directory.Delete(root, recursive: true);
}
