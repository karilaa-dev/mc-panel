using McPanel.Api.Contracts;
using McPanel.Api.Infrastructure;

namespace McPanel.Api.Services;

/// <summary>
/// Conflicts an install can resolve only by replacing an installed file: the same file name with
/// other content, the same plugin ID in another file, or another version of a dependency. Without
/// a confirmation the install stops and the problem lists every installed file it would replace
/// with the file that takes its place. A confirmation names each installed file by name, the
/// SHA-512 it was shown with and the SHA-512 of the file shown taking its place; when either side
/// changed since (the installed file was edited, or the incoming JAR or resolved version is now
/// different) nothing is replaced and the conflict is reported again. A confirmed file that no
/// longer conflicts is left alone.
/// </summary>
internal static class ExtensionConflicts
{
    public const string ReplaceRequiredCode = "EXTENSION_REPLACE_REQUIRED";
    private const int MaximumConfirmations = 100;

    /// <summary>
    /// Ends the detail of every replace-required conflict. A queued job keeps only its error text, so
    /// the browser recognizes a conflict found while the job ran by this sentence and asks for a
    /// fresh preview to show the prompt (EXTENSION_REPLACE_PROMPT in the web client's api.ts).
    /// </summary>
    public const string ConfirmSingle = "Confirm the replacement to continue.";
    public const string ConfirmMany = "Confirm the replacements to continue.";

    public static IReadOnlyDictionary<string, (string Installed, string Incoming)> Confirmations(
        IReadOnlyList<ConfirmedExtensionReplacementDto>? replace)
    {
        var result = new Dictionary<string, (string Installed, string Incoming)>(StringComparer.Ordinal);
        if (replace is null) return result;
        if (replace.Count > MaximumConfirmations)
            throw PanelProblems.Validation("Too many files were confirmed for replacement.");
        foreach (var item in replace)
        {
            if (item is null || string.IsNullOrWhiteSpace(item.FileName) || item.FileName.Length > 255 ||
                item.FileName.Any(char.IsControl) || string.IsNullOrWhiteSpace(item.Sha512) || item.Sha512.Length > 256 ||
                string.IsNullOrWhiteSpace(item.IncomingSha512) || item.IncomingSha512.Length > 256)
                throw PanelProblems.Validation("A confirmed replacement is invalid.");
            result[item.FileName] = (item.Sha512, item.IncomingSha512);
        }
        return result;
    }

    /// <summary>Whether this installed content was confirmed for replacement by exactly this incoming content.</summary>
    public static bool IsConfirmed(
        IReadOnlyDictionary<string, (string Installed, string Incoming)> confirmations,
        string fileName, string? sha512, string? incomingSha512) =>
        sha512 is not null && incomingSha512 is not null && confirmations.TryGetValue(fileName, out var confirmed) &&
        string.Equals(confirmed.Installed, sha512, StringComparison.OrdinalIgnoreCase) &&
        string.Equals(confirmed.Incoming, incomingSha512, StringComparison.OrdinalIgnoreCase);

    /// <summary>Stops the install, listing every replacement it needs. The code stays the one the conflict had before replacement was offered.</summary>
    public static PanelException ReplaceRequired(string code, string title, IReadOnlyList<ExtensionReplacementDto> replacements)
    {
        var detail = string.Join(" ", replacements.Select(Describe)) +
                     " " + (replacements.Count == 1 ? ConfirmSingle : ConfirmMany);
        return new PanelException(StatusCodes.Status409Conflict, code, title, detail)
        {
            Extensions = new Dictionary<string, object?> { ["replacements"] = replacements }
        };
    }

    public static string Describe(ExtensionReplacementDto replacement) =>
        $"{Label(replacement.Installed)} is already installed and would be replaced by {Label(replacement.Incoming)}.";

    private static string Label(ExtensionReplacementFileDto file) =>
        file.Version is { Length: > 0 } version
            ? $"{file.Name ?? file.FileName} {version} ({file.FileName})"
            : $"{file.Name ?? file.FileName} ({file.FileName})";

    /// <summary>One entry per installed file; a file that conflicts for several reasons is listed once.</summary>
    public static List<ExtensionReplacementDto> Distinct(IEnumerable<ExtensionReplacementDto> replacements) =>
        replacements.DistinctBy(x => x.Installed.FileName, StringComparer.Ordinal).ToList();
}
