# Example image for a jig stage that uses OpenCode. jig never builds or pulls images:
#   docker build -f docker/opencode.Dockerfile -t jig-opencode .
# The harness and bun must be in the image; so must the tools of agent-visible checks.
FROM oven/bun:1.4.4-debian

RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates \
 && rm -rf /var/lib/apt/lists/*

# Keep the version in sync with devDependencies in package.json (jig's own OpenCode pin).
RUN bun add -g @opencode/cli@2.4.2
