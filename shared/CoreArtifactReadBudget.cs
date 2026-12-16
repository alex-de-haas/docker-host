namespace Haas.Hosty.Launch;

/// <summary>Bounds the metadata read by Core's on-demand artifact inspection.</summary>
internal sealed class CoreArtifactReadBudget
{
    private const int MaxEntries = 4_096;
    private const long MaxMetadataBytes = 8 * 1024 * 1024;
    private int entries;
    private long metadataBytes;

    internal void Entry()
    {
        if (++entries > MaxEntries) throw new IOException("Artifact inspection reached its entry limit.");
    }

    internal bool CanReadMetadata(string path)
    {
        var info = new FileInfo(path);
        if (!info.Exists) return false;
        if ((info.Attributes & FileAttributes.ReparsePoint) != 0)
            throw new IOException("Artifact ownership metadata is linked.");
        if (info.Length > 256 * 1024 || (metadataBytes += info.Length) > MaxMetadataBytes)
            throw new IOException("Artifact inspection reached its metadata limit.");
        return true;
    }
}
