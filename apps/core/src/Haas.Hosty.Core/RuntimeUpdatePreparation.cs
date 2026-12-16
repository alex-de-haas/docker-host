namespace Haas.Hosty.Core;

// Artifact preparation must never run setup, containers, hooks, or app-data mutations.
internal interface IImageArtifactPreparation
{
    Task PrepareImagesAsync(RuntimeAppManifestSelection selection, IReadOnlyDictionary<string, ArtifactLock>? reviewed,
        CancellationToken ct);

    async Task<Dictionary<string, ArtifactLock>> PrepareStorageRollbackImagesAsync(
        RuntimeAppManifestSelection selection, AppRecord app, CancellationToken ct)
    {
        var locks = new Dictionary<string, ArtifactLock>(app.ArtifactLocks ?? new Dictionary<string, ArtifactLock>(), StringComparer.Ordinal);
        foreach (var service in selection.Services.Where(service => service.Image is not null))
        {
            if (service.Image!.Digest is { } digest && !locks.ContainsKey(service.Key))
                locks[service.Key] = new("image", digest, service.Image.Reference, null, null, DateTimeOffset.UtcNow);
            if (locks.GetValueOrDefault(service.Key)?.ImageDigest is null)
                throw new AppLifecycleException("storage_migration_rollback_artifact_unavailable",
                    $"Core cannot verify the previous image of service '{service.Key}'.");
        }
        await PrepareImagesAsync(selection, locks, ct);
        return locks;
    }
}

internal sealed partial class DockerRuntimeAdapter : IImageArtifactPreparation
{
    public async Task<Dictionary<string, ArtifactLock>> PrepareStorageRollbackImagesAsync(
        RuntimeAppManifestSelection selection, AppRecord app, CancellationToken ct)
    {
        var locks = new Dictionary<string, ArtifactLock>(app.ArtifactLocks ?? new Dictionary<string, ArtifactLock>(), StringComparer.Ordinal);
        foreach (var service in selection.Services.Where(service => service.Image is not null))
        {
            var image = service.Image!;
            var prior = locks.GetValueOrDefault(service.Key);
            if (image.Digest is not null || prior is { ImageDigest: not null })
            {
                var (_, resolved) = await ResolveImageRunReferenceAsync(image, prior, ct);
                locks[service.Key] = resolved;
                continue;
            }

            // An older Core may not have saved the content identity yet. Prefer the exact image
            // of the old instance-owned container. Only an app that never ran may resolve its
            // locally present tag, since it has no previously executed digest to recover.
            var name = BuildContainerName(config.InstanceId, app.Id, service.Key);
            var inspected = await RunRawAsync(["container", "inspect", "--format",
                "{{.Image}}\t{{index .Config.Labels \"hosty.app.id\"}}\t{{index .Config.Labels \"hosty.instance\"}}\t{{index .Config.Labels \"hosty.app.service\"}}", name], ct);
            string? identity = null;
            if (inspected.ExitCode == 0)
            {
                var fields = inspected.StandardOutput.TrimEnd('\r', '\n').Split('\t');
                if (fields is [var actual, var owner, var ownerInstance, var ownerService]
                    && owner == app.Id && ownerInstance == config.InstanceId && ownerService == service.Key)
                    identity = actual;
            }
            else if (inspected.StandardError.Contains("No such", StringComparison.OrdinalIgnoreCase)
                && app.AppliedSourceManifestDigest is null && app.LaunchProgress is null
                && !AppRuntimeStates.IsUp(app.RuntimeState))
            {
                var available = await RunRawAsync(["image", "inspect", "--format", "{{.Id}}", image.Reference], ct);
                if (available.ExitCode == 0) identity = available.StandardOutput.Trim();
            }

            if (!Haas.Hosty.Releases.ArtifactIdentity.IsDigest(identity)
                || !await ImageExistsLocallyAsync(identity!, ct))
                throw new AppLifecycleException("storage_migration_rollback_artifact_unavailable",
                    $"Core cannot verify the previous image of service '{service.Key}'.");
            locks[service.Key] = new("local-image", identity, image.Reference, null, null, DateTimeOffset.UtcNow);
        }
        return locks;
    }

    public async Task PrepareImagesAsync(RuntimeAppManifestSelection selection,
        IReadOnlyDictionary<string, ArtifactLock>? reviewed, CancellationToken ct)
    {
        foreach (var service in selection.Services.Where(service => service.Image is not null && service.Runtime.Build is null))
        {
            var locked = reviewed?.GetValueOrDefault(service.Key);
            if (locked is null || !Haas.Hosty.Releases.ArtifactIdentity.IsDigest(locked.ImageDigest))
                throw new AppLifecycleException("image_revision_unavailable", $"Service '{service.Key}' has no reviewed image digest. Refresh the update check.");
            var exact = service.Image! with { Digest = locked.ImageDigest };
            if (service.Image!.Digest is { } authored && authored != locked.ImageDigest)
                throw new AppLifecycleException("image_digest_mismatch", $"Service '{service.Key}' differs from its reviewed manifest digest.");
            _ = await ResolveImageRunReferenceAsync(exact, locked, ct);
        }
    }
}
