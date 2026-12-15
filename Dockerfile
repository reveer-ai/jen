# Four images from one checkout: docker build --target agent -t jen-agent .,
# docker build --target runtime -t jen-runtime .,
# docker build --target workspace -t jen-workspace . and
# docker build --target egress -t jen-egress .

# An agent: only src/agent/ and its dependencies, with jen's LICENSE and
# NOTICE, run as uid 1000.
FROM node:26-slim AS agent
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src/agent ./src/agent
COPY LICENSE NOTICE ./
RUN mkdir /state && chown node:node /state
USER node
VOLUME /state
EXPOSE 8080
ENTRYPOINT ["node", "src/agent/main.ts"]

# The runtime: only src/runtime/, which uses Node's built-ins alone, with
# jen's LICENSE and NOTICE, run as root so it can use the engine's socket.
# package.json makes it an ES module.
FROM node:26-slim AS runtime
WORKDIR /app
COPY package.json ./
COPY src/runtime ./src/runtime
COPY LICENSE NOTICE ./
EXPOSE 8080
ENTRYPOINT ["node", "src/runtime/main.ts"]

# A workspace, where an agent's commands run: the agent's whole toolset and
# none of jen's code. The base image's node user is renamed agent (uid 1000),
# whose home is the workspace volume. The runtime sends what runs each command
# with it. For a workspace with internet: CA certificates, pip and venv, which
# install into the home despite Debian marking its Python externally managed,
# npm's global installs in the home too, with both on the path, and an SSH
# client with GitHub's published host keys (api.github.com/meta).
FROM node:26-slim AS workspace
RUN apt-get update \
  && apt-get install -y --no-install-recommends git python3 python3-pip python3-venv procps curl ripgrep jq \
    ca-certificates openssh-client \
  && rm -rf /var/lib/apt/lists/* \
  && groupmod -n agent node \
  && usermod -l agent -d /home/agent -m node \
  && printf '[global]\nbreak-system-packages = true\n' > /etc/pip.conf
COPY <<KEYS /etc/ssh/ssh_known_hosts
github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl
github.com ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBEmKSENjQEezOmxkZMy7opKgwFB9nkt5YRrYMjNuG5N87uRgg6CLrbo5wAdT/y6v0mKV0U2w0WZ2YB/++Tpockg=
github.com ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABgQCj7ndNxQowgcQnjshcLrqPEiiphnt+VTTvDP6mHBL9j1aNUkY4Ue1gvwnGLVlOhGeYrnZaMgRK6+PKCUXaDbC7qtbW8gIkhL7aGCsOr/C56SJMy/BCZfxd1nWzAOxSDPgVsmerOBYfNqltV9/hWCqBywINIR+5dIg6JTJ72pcEpEjcYgXkE2YEFXV1JHnsKgbLWNlhScqb2UmyRkQyytRLtL+38TGxkxCflmO+5Z8CSSNY7GidjMIZ7Q4zMjA2n1nGrlTDkzwDCsw+wqFPGQA179cnfGWOWRVruj16z6XyvxvjJwbz0wQZ75XK5tKSb7FNyeIEs4TT4jk+S4dhPeAUC5y+bDYirYgM4GC7uEnztnZyaVWQ7B381AK4Qdrwt51ZqExKbQpTUNn+EjqoTwvqNj4kqx5QUCI0ThS/YkOxJCXmPUWZbhjpCg56i+2aB6CmK2JGhn57K5mj0MNdBXA4/WnwH6XoPWJzK5Nyu2zB3nAZp+S5hpQs+p1vN1/wsjk=
KEYS
ENV PATH=/home/agent/.local/bin:$PATH NPM_CONFIG_PREFIX=/home/agent/.local
USER agent
WORKDIR /home/agent
ENTRYPOINT []
CMD ["sleep", "infinity"]

# The egress proxy and each granted workspace's helper: only src/egress/, which
# uses Node's built-ins alone, with jen's LICENSE and NOTICE, and tun2proxy's
# static binary and license, pinned by digest and checksum. /egress belongs to
# node, so a new volume mounted there copies that ownership. The proxy runs as
# node, and the runtime runs a helper as root.
FROM ghcr.io/tun2proxy/tun2proxy:v0.8.8@sha256:b55dff7466db779f9dbc4e1cdd5c2c10bfebc5494d12cee68a1330ee05c2b33a AS tun2proxy

FROM node:26-slim AS egress
RUN apt-get update \
  && apt-get install -y --no-install-recommends iproute2 \
  && rm -rf /var/lib/apt/lists/* \
  && mkdir -p /egress /app/third-party/tun2proxy && chown node:node /egress
COPY --from=tun2proxy /usr/bin/tun2proxy-bin /usr/local/bin/tun2proxy
ADD --chmod=644 --checksum=sha256:8cddc80ccbbb14a8a3d7fee1fc1795d7fcd647f4c7063ad95246f9ff24b407c7 \
  https://raw.githubusercontent.com/tun2proxy/tun2proxy/v0.8.8/LICENSE /app/third-party/tun2proxy/LICENSE
WORKDIR /app
COPY package.json ./
COPY src/egress ./egress
COPY LICENSE NOTICE ./
USER node
ENTRYPOINT []
CMD ["node", "/app/egress/main.ts"]

# jen's machine for an Apple silicon Mac, a Linux VM whose only job is to give
# jen a Docker engine: docker build --target machine --output dist/machine .
# It exports the kernel, the initramfs and the system disk, which
# src/machine/build.sh describes. Alpine is pinned by digest and its kernel by
# minor version, since Alpine keeps only each package's latest patch in a
# release, so an exact pin would stop building. The engine is Docker's own
# static build for Linux, pinned exactly and checked against its checksum, with
# the same version as the macOS client in scripts/machine.ts. Alpine's runc,
# built against musl, starts every container with signal 34 ignored.
FROM --platform=linux/arm64 alpine:3.24.4@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf AS machine-system
ARG DOCKER_ENGINE=29.9.3
ADD --checksum=sha256:1b27fd739378ef938401e81ce5afb73b7ad7432d4f598814a9ff5f826bb464d2 \
  https://download.docker.com/linux/static/stable/aarch64/docker-${DOCKER_ENGINE}.tgz /tmp/docker.tgz
RUN apk add --no-cache openrc busybox-openrc ifupdown-ng socat e2fsprogs ca-certificates iptables \
  linux-virt~6.18 docker-openrc \
  && tar -xzf /tmp/docker.tgz -C /usr/bin --strip-components 1 \
    docker/dockerd docker/containerd docker/containerd-shim-runc-v2 docker/runc docker/docker-init docker/docker-proxy \
  && rm /tmp/docker.tgz \
  && addgroup -S docker
COPY src/machine/system/ /
RUN for s in devfs dmesg; do rc-update add $s sysinit; done \
  && for s in modules sysctl hostname bootmisc networking seedrng; do rc-update add $s boot; done \
  && for r in engine port clock stop; do ln -s jen-relay /etc/init.d/jen-relay.$r && rc-update add jen-relay.$r default; done \
  && rc-update add docker default \
  && for s in killprocs mount-ro savecache; do rc-update add $s shutdown; done

FROM --platform=linux/arm64 alpine:3.24.4@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf AS machine-build
RUN apk add --no-cache busybox-static cpio kmod squashfs-tools
COPY --from=machine-system / /rootfs/
COPY src/machine/build.sh /build/
COPY src/machine/initramfs /build/initramfs/
RUN sh /build/build.sh /rootfs /out

FROM scratch AS machine
COPY --from=machine-build /out/ /
