import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Firefox's application ID. Its forks keep it; Thunderbird, which has the same layout, does not.
const FIREFOX_APP_ID = "ID={ec8030f7-c20a-464f-9b0e-13a3a9e97384}";

const KNOWN_BROWSERS = [
  { name: "Firefox", bin: "firefox" },
  { name: "Firefox ESR", bin: "firefox-esr" },
  { name: "Firefox Developer Edition", bin: "firefox-developer-edition" },
  { name: "LibreWolf", bin: "librewolf" },
  { name: "Zen", bin: "zen-browser" },
  { name: "Waterfox", bin: "waterfox" },
  { name: "Floorp", bin: "floorp" },
];

export interface Browser {
  name: string;
  command: string;
}

function readTextOrEmpty(filePath: string): string {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return "";
  }
}

/**
 * Find the executable of Firefox or one of its forks from an app bundle or a binary. Returns null
 * for everything else, including Snap and Flatpak launchers: they have no application.ini next to
 * them, and their sandbox could not open a profile in a hidden folder anyway.
 */
export function resolveFirefoxTypeBinary(inputPath: string): string | null {
  const appPath = /^.*?\.app(?=\/|$)/.exec(inputPath)?.[0];
  if (appPath) {
    const contents = path.join(appPath, "Contents");
    if (!readTextOrEmpty(path.join(contents, "Resources", "application.ini")).includes(FIREFOX_APP_ID)) {
      return null;
    }
    const plist = readTextOrEmpty(path.join(contents, "Info.plist"));
    const executable = /<key>CFBundleExecutable<\/key>\s*<string>([^<]+)<\/string>/.exec(plist)?.[1];
    return executable ? path.join(contents, "MacOS", executable) : null;
  }

  if (!fs.existsSync(inputPath)) return null;
  const binary = fs.realpathSync(inputPath);
  const ini = readTextOrEmpty(path.join(path.dirname(binary), "application.ini"));
  return ini.includes(FIREFOX_APP_ID) ? binary : null;
}

export function findBrowsers(): Browser[] {
  return KNOWN_BROWSERS.flatMap(({ name, bin }) => {
    const candidates =
      process.platform === "darwin"
        ? ["/Applications", path.join(os.homedir(), "Applications")].map((dir) => path.join(dir, `${name}.app`))
        : [
            Bun.which(bin) ?? "",
            // Distributions often put a shell script on the PATH that starts the binary in one of these
            ...["/usr/lib", "/usr/lib64", "/usr/share", "/opt"].map((dir) => path.join(dir, bin, bin)),
          ];
    const command = candidates.map(resolveFirefoxTypeBinary).find((found) => found !== null);
    return command ? [{ name, command }] : [];
  });
}
