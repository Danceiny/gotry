# The replica image of the UAT drill (docs/ops/aaas-uat-drill.md).
#
# The base is the node image this host already has; nothing is pulled from a registry beyond the three packages below.
# The host's node_modules is never mounted into a replica: better-sqlite3 is a native module and the host's build is
# for another platform, so a container gets its own Linux install.
FROM node:24.20.0-bookworm

WORKDIR /deps
COPY replica-deps/package.json replica-deps/package-lock.json ./
# --ignore-scripts on purpose: better-sqlite3 ships its prebuilt binaries (prebuilds/linux-x64.node among them) inside
# the package and loads them directly, and esbuild finds its platform package without its postinstall. Without this npm
# would run its default `node-gyp rebuild` for the binding.gyp the package carries, compile SQLite from source, and on
# a host that emulates this image's platform that takes longer than the drill itself.
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund

# The repository is mounted read-only at run time, `ts/src` and `ts/scripts` into /app/ts. Node resolves the packages
# those files import by walking up from them, so the install is reachable through this link and nothing of the host's
# own node_modules is in the way.
RUN mkdir -p /app/ts && ln -s /deps/node_modules /app/ts/node_modules

WORKDIR /app/ts
