// electron-builder afterPack hook: stages the embedded @crowdspace/server
// bundle (dist + migrations + transitive production node_modules + workspace
// packages) into <appOutDir>/resources/server/ so both dynamic buildServer()
// import (utility/embedded-backend.ts) and forked plain-Node migrations
// (main/ensure-database.ts with ELECTRON_RUN_AS_NODE=1) resolve real files
// outside app.asar.
"use strict";

const fs = require("node:fs");
const path = require("node:path");

const TEST_OR_MAP_RE = /\.(test|spec)\.(js|cjs|mjs|d\.ts)$|\.map$/;

function copyDirFiltered(src, dest, opts = {}) {
  const { skipNodeModules = false, skipTestsAndMaps = false } = opts;
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (skipNodeModules && entry.name === "node_modules") continue;
    if (entry.name === ".bin") continue;
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isSymbolicLink()) {
      const real = fs.realpathSync(srcPath);
      const stat = fs.statSync(real);
      if (stat.isDirectory()) {
        copyDirFiltered(real, destPath, opts);
      } else if (!skipTestsAndMaps || !TEST_OR_MAP_RE.test(entry.name)) {
        fs.copyFileSync(real, destPath);
      }
      continue;
    }
    if (entry.isDirectory()) {
      copyDirFiltered(srcPath, destPath, opts);
    } else if (entry.isFile()) {
      if (skipTestsAndMaps && TEST_OR_MAP_RE.test(entry.name)) continue;
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

function resolvePkgDir(name, fromDir, rootNodeModules) {
  let cur = fromDir;
  while (true) {
    const candidate = path.join(cur, "node_modules", name);
    if (fs.existsSync(path.join(candidate, "package.json"))) {
      return candidate;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  const rootCandidate = path.join(rootNodeModules, name);
  if (fs.existsSync(path.join(rootCandidate, "package.json"))) {
    return rootCandidate;
  }
  return null;
}

module.exports = async function afterPack(context) {
  const desktopDir = path.resolve(__dirname, "..");
  const repoRoot = path.resolve(desktopDir, "..", "..");
  const packagesDir = path.join(repoRoot, "packages");
  const serverPkgDir = path.join(packagesDir, "server");
  const serverDistDir = path.join(serverPkgDir, "dist");
  const rootNodeModules = path.join(repoRoot, "node_modules");

  const requiredFiles = [
    path.join(serverDistDir, "create-app.js"),
    path.join(serverDistDir, "db", "bootstrap.js"),
    path.join(serverDistDir, "db", "migrations"),
  ];
  for (const required of requiredFiles) {
    if (!fs.existsSync(required)) {
      throw new Error(
        `[after-pack] Missing built server artifact: ${required}. Run "npm run build" before packaging desktop.`,
      );
    }
  }

  const resourcesDir = path.join(context.appOutDir, "resources");
  const targetServerDir = path.join(resourcesDir, "server");
  const targetServerDist = path.join(targetServerDir, "dist");
  const targetNodeModules = path.join(targetServerDir, "node_modules");

  fs.rmSync(targetServerDir, { recursive: true, force: true });
  fs.mkdirSync(targetNodeModules, { recursive: true });

  // Minimal ESM package manifest so Node resolves server/dist/*.js as ESM and
  // looks up dependencies inside resources/server/node_modules/.
  fs.writeFileSync(
    path.join(targetServerDir, "package.json"),
    `${JSON.stringify({ name: "@crowdspace/server", private: true, type: "module" }, null, 2)}\n`,
    "utf8",
  );

  // Copy compiled server dist + drizzle migrations (excluding test files/maps).
  copyDirFiltered(serverDistDir, targetServerDist, { skipTestsAndMaps: true });

  // Walk transitive production dependencies of @crowdspace/server.
  const visited = new Set();
  const copiedTargets = new Set();

  function collect(pkgJsonPath) {
    const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8"));
    const dir = path.dirname(pkgJsonPath);
    const requiredDeps = pkg.dependencies || {};
    const optionalDeps = pkg.optionalDependencies || {};
    const allDeps = { ...optionalDeps, ...requiredDeps };

    for (const depName of Object.keys(allDeps)) {
      const isOptionalOnly = !(depName in requiredDeps) && depName in optionalDeps;
      const resolvedDir = resolvePkgDir(depName, dir, rootNodeModules);
      if (!resolvedDir) {
        if (isOptionalOnly) continue;
        throw new Error(
          `[after-pack] Required dependency "${depName}" (from ${pkg.name || pkgJsonPath}) was not found in node_modules.`,
        );
      }

      const realDir = fs.realpathSync(resolvedDir);
      const isWorkspace =
        realDir.startsWith(packagesDir + path.sep) || realDir === packagesDir;

      const destDir = isWorkspace
        ? path.join(targetNodeModules, depName)
        : path.join(targetNodeModules, path.relative(rootNodeModules, resolvedDir));

      if (!copiedTargets.has(destDir)) {
        copiedTargets.add(destDir);
        if (isWorkspace) {
          const wsDist = path.join(realDir, "dist");
          if (!fs.existsSync(wsDist)) {
            throw new Error(
              `[after-pack] Missing built workspace dist for ${depName}: ${wsDist}. Run "npm run build" first.`,
            );
          }
          fs.mkdirSync(destDir, { recursive: true });
          fs.copyFileSync(
            path.join(realDir, "package.json"),
            path.join(destDir, "package.json"),
          );
          copyDirFiltered(wsDist, path.join(destDir, "dist"), {
            skipTestsAndMaps: true,
          });
        } else {
          copyDirFiltered(realDir, destDir, { skipNodeModules: true });
        }
      }

      const visitKey = `${realDir}::${destDir}`;
      if (!visited.has(visitKey)) {
        visited.add(visitKey);
        collect(path.join(realDir, "package.json"));
      }
    }
  }

  collect(path.join(serverPkgDir, "package.json"));
  console.log(
    `[after-pack] Staged embedded server + ${copiedTargets.size} production packages into ${targetServerDir}`,
  );
};
