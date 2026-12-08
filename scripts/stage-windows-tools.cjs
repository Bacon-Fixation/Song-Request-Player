const { join } = require("node:path");
const {
  stageWindowsTools,
  ytVersion,
  nodeVersion,
} = require("../src/windows-youtube-tools.cjs");

async function main() {
  if (process.platform !== "win32")
    throw new Error("Build the Windows installer on a Windows machine.");
  const target = join(__dirname, "..", "build", "windows-youtube-tools");
  await stageWindowsTools(target, { includeLicenses: true });
  console.log(
    `Staged yt-dlp ${ytVersion} and Node.js ${nodeVersion} for Windows x64.`,
  );
}

main().catch((error) => {
  console.error(
    "Could not stage the Windows YouTube tools:",
    error.cause?.code || error.message,
  );
  process.exitCode = 1;
});
