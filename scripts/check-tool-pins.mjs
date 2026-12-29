import { globSync, readFileSync } from "node:fs";

const read = (path) => readFileSync(path, "utf8").trim();
const pkg = JSON.parse(read("package.json"));
const playwright = pkg.devDependencies["@playwright/test"];
const digest = JSON.parse(read(".github/playwright-image-digests.json"))[playwright];

// Check metadata independently. A registry outage must not suppress the other comparisons.
async function check(name, pinned, latest) {
  try {
    const current = await latest();
    if (!current) throw new Error("No release metadata");
    console.log(`${name} pinned ${pinned}, upstream ${current}`);
    if (pinned !== current)
      console.log(`::warning::Review ${name} pin (${pinned ?? "missing"} vs ${current})`);
  } catch (error) {
    console.log(`::warning::Could not check ${name}: ${error.message}`);
  }
}

async function get(url, init) {
  const response = await fetch(url, { signal: AbortSignal.timeout(15000), ...init });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response;
}
const npmVersion = async (name) =>
  (await (await get(`https://registry.npmjs.org/${name}/latest`)).json()).version;

const actions = new Map();
for (const path of globSync([".github/workflows/*.yml", ".github/actions/**/action.yml"])) {
  for (const [, repo, sha] of read(path).matchAll(/uses:\s+([\w.-]+\/[\w.-]+)@([a-f0-9]{40})/g)) {
    actions.set(repo + "@" + sha, { repo, sha });
  }
}
const github = async (path) => (await get("https://api.github.com/repos/" + path)).json();

await Promise.all([
  check("Node", read(".node-version"), async () => {
    const versions = await (await get("https://nodejs.org/dist/index.json")).json();
    const major = read(".node-version").split(".")[0];
    return versions.find(({ version }) => version.startsWith("v" + major + "."))?.version.slice(1);
  }),
  check("Bun", read(".bun-version"), () => npmVersion("bun")),
  check("pnpm", pkg.packageManager.split("@")[1], () => npmVersion("pnpm")),
  check("Playwright", playwright, () => npmVersion("@playwright%2ftest")),
  check("Playwright image", digest, async () =>
    (
      await get(`https://mcr.microsoft.com/v2/playwright/manifests/v${playwright}-noble`, {
        method: "HEAD",
        headers: {
          Accept:
            "application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json",
        },
      })
    ).headers.get("docker-content-digest"),
  ),
  ...[...actions.values()].map(({ repo, sha }) =>
    check(repo, sha, async () => {
      const release = await github(repo + "/releases/latest");
      return (await github(repo + "/commits/" + encodeURIComponent(release.tag_name))).sha;
    }),
  ),
]);
