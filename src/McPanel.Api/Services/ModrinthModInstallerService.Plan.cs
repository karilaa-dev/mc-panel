using System.Text.Json;
using McPanel.Api.Contracts;
using McPanel.Api.Data;

namespace McPanel.Api.Services;

public sealed partial class ModrinthModInstallerService
{
    private sealed class Preview
    {
        internal List<ExtensionReplacementDto> Conflicts { get; } = [];
        internal ExtensionPlanDto? Plan { get; set; }
    }

    private static ExtensionPlanDto DescribePlan(ServerEntity server, bool running,
        ModrinthVersion version, ModrinthFile file,
        IReadOnlyList<(ModrinthVersion Version, ModrinthFile File)> dependencies,
        IReadOnlyList<ModrinthDependencyDto> requirements, IReadOnlyList<InstalledModrinthArtifact> installed,
        InstallPlan plan)
    {
        var proposed = dependencies.Prepend((Version: version, File: file)).ToList();
        var chosen = proposed.ToDictionary(d => d.Version.ProjectId, StringComparer.Ordinal);
        var files = new List<ExtensionPlanItemDto>();
        var affected = new HashSet<string>(chosen.Keys, StringComparer.Ordinal);
        foreach (var item in proposed)
        {
            var sameProject = installed.Where(old => old.ProjectId == item.Version.ProjectId).ToList();
            var writes = plan.Installables.ContainsKey(item.File.FileName);
            var action = !writes ? "Keep" : sameProject.Count > 0 ? "Replace" : "Add";
            files.Add(new(item.Version.Name, item.Version.ProjectId, item.Version.Id, item.Version.Number,
                item.File.FileName, action, writes ? item.File.Size : 0));
        }

        foreach (var required in requirements.DistinctBy(d => (d.ProjectId, d.VersionId, d.FileName)))
        {
            var project = required.ProjectId;
            var name = required.ProjectTitle ?? required.FileName ?? project ?? required.VersionId ?? "External dependency";
            if (string.IsNullOrWhiteSpace(project))
            {
                files.Add(new(name, null, required.VersionId, null, required.FileName, "Skip", 0,
                    "External dependency. Install it manually before starting the server."));
                continue;
            }
            affected.Add(project);
            if (chosen.TryGetValue(project, out var selected))
            {
                if (string.IsNullOrWhiteSpace(required.VersionId) || selected.Version.Id == required.VersionId) continue;
                files.Add(new(name, project, required.VersionId, null, required.FileName, "Skip", 0,
                    $"Requires {required.VersionId}, but this plan selects {selected.Version.Number}."));
                continue;
            }
            var existing = installed.Where(i => i.ProjectId == project).ToList();
            var match = existing.FirstOrDefault(i => string.IsNullOrWhiteSpace(required.VersionId) || required.VersionId == i.VersionId);
            if (match is not null)
                files.Add(new(name, project, match.VersionId, match.VersionNumber, match.FileName, "Keep", 0));
            else
                files.Add(new(name, project, required.VersionId, null, required.FileName, "Skip", 0, existing.Count == 0
                    ? "Required dependency is missing and was left out of this plan."
                    : $"Requires {required.VersionId}. Keeping installed version {existing[0].VersionNumber} leaves the requirement unmet."));
        }

        // Bind an override to exactly the versions and installed content shown. File collisions
        // additionally require the existing per-file, two-sided replacement confirmations.
        var revision = Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(JsonSerializer.SerializeToUtf8Bytes(new
        {
            server.Kind,
            server.Version,
            Selected = proposed.OrderBy(p => p.Version.ProjectId, StringComparer.Ordinal).Select(p =>
                new { p.Version.ProjectId, p.Version.Id, p.File.Sha512, p.File.FileName }),
            Existing = installed.Where(i => affected.Contains(i.ProjectId)).OrderBy(i => i.FileName, StringComparer.Ordinal)
                .Select(i => new { i.ProjectId, i.VersionId, i.FileName, i.Sha512 }),
            Decisions = files.Select(i => new { i.ProjectId, i.VersionId, i.FileName, i.Action }),
        })));
        return new(files, revision, server.Kind.ToString(), server.Version,
            running && (plan.Installables.Count > 0 || plan.ReplacedMain.Count > 0), files.Any(i => i.Warning is not null));
    }
}
