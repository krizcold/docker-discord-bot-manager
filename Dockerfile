# Discord Bot Manager Dockerfile
# Uses Docker-in-Docker to manage bot containers
#
# Multi-stage build: npm install + tsc run natively on the build host,
# only the final image is multi-platform. This avoids slow QEMU emulation
# for arm64 builds in CI.

# Stage 1: Build (runs natively on the CI runner's architecture)
FROM --platform=$BUILDPLATFORM node:24-alpine AS builder

WORKDIR /app

# Copy package files
COPY package*.json ./

# Install dependencies (native speed, no QEMU)
RUN npm install

# Copy source code
COPY . .

# Compile TypeScript (the build script is plain tsc)
RUN npm run build

# Stage 2: Runtime (built for each target platform)
FROM node:24-alpine

# Install Docker CLI (to communicate with host Docker). docker-cli-buildx
# provides BuildKit support, required to build Dockerfiles that use
# `RUN --mount=...`; without it those builds fall back to the legacy builder
# and fail. openssl generates the fleet database's pinned replication certs
# (the postgres:16-alpine sidecar has no openssl CLI of its own). ttyd serves
# the dbm terminal frame to a browser in the Yundera terminal service.
RUN apk add --no-cache docker-cli docker-cli-buildx docker-cli-compose git openssl nano 'ttyd~1.7.7'
RUN ttyd --version

# Trust any repository we operate on (bind-mounted source repos may have
# mismatched UIDs after CasaOS post-deploy chown). Scoped to this image only.
RUN git config --global --add safe.directory '*'

WORKDIR /app

# Copy package files and install production dependencies only
COPY package*.json ./
RUN npm install --omit=dev

# Copy built artifacts from builder stage
COPY --from=builder /app/dist ./dist

# Create data directory
RUN mkdir -p /data/data/bots

# The local socket's folder. Docker copies this mode into a new named volume, and on Yundera the terminal
# service's user 1000 must pass through it to reach the socket.
RUN mkdir -p /run/dbm && chmod 0755 /run/dbm

# The port answers only the bots' five hooks
EXPOSE 8080

# Set environment variables
ENV NODE_ENV=production
ENV DATA_DIR=/data/data
ENV PORT=8080
ENV MANAGER_SOCKET=/run/dbm/manager.sock
# The commit this image was built from: the self-update and CI pass it, so
# the version surface can tell the running build from the checkout beside it.
ARG BUILD_COMMIT=
ENV MANAGER_BUILD_COMMIT=$BUILD_COMMIT

# Start the application. The test is part of the command, since a file of a damaged image can be empty too.
CMD ["sh", "-c", "if [ ! -s dist/index.js ]; then echo \"[Init] The manager's files in this image are missing or empty: the image is damaged, which a hard stop of the machine while the image was built or pulled can do. Run ./update.sh (on Windows ./update.ps1) in the manager's folder on the host: it builds a whole image, or says how to replace one that was pulled.\" >&2; exit 1; fi; exec npm start"]
