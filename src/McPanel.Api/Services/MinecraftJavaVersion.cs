using McPanel.Api.Data;
using McPanel.Api.Infrastructure;

namespace McPanel.Api.Services;

public static class MinecraftJavaVersion
{
    public static int Required(ServerKind kind, string version, int recorded = 0) => recorded > 0 ? recorded : kind switch
    {
        ServerKind.Paper => DistributionCatalogService.InferPaperJava(version),
        ServerKind.Velocity => 17,
        ServerKind.Calcite => 0,
        _ => Required(version)
    };

    public static bool Compatible(ServerKind kind, int required, int actual) =>
        kind == ServerKind.Forge && required == 8 ? actual == 8 : actual >= required;

    public static void RequireCompatible(ServerKind kind, string version, int required, int actual)
    {
        if (Compatible(kind, required, actual)) return;
        var software = kind == ServerKind.Velocity ? "Velocity" : kind == ServerKind.Forge ? "Forge for Minecraft" : "Minecraft";
        var qualifier = kind == ServerKind.Forge && required == 8 ? " exactly" : " or newer";
        throw new PanelException(400, "JAVA_VERSION_INCOMPATIBLE", $"{software} {version} requires Java {required}{qualifier}.");
    }

    public static int Required(string version)
    {
        var pieces = version.Split('-', '+')[0].Split('.');
        if (pieces.Length > 0 && int.TryParse(pieces[0], out var calendar) && calendar >= 26) return 25;
        if (pieces.Length < 2 || !int.TryParse(pieces[1], out var minor)) return 21;
        var patch = pieces.Length > 2 && int.TryParse(pieces[2], out var value) ? value : 0;
        return minor > 20 || minor == 20 && patch >= 5 ? 21 : minor >= 18 ? 17 : minor == 17 ? 16 : 8;
    }
}
