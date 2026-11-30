FROM node:22-alpine

# Set by CI: the git tag without "v" (0.5.0) or main-<commit>; empty = version from package.json
ARG HOMERADIO_VERSION=""

ENV NODE_ENV=production \
    HOMERADIO_PORT=8420 \
    HOMERADIO_MUSIC_DIR=/music \
    HOMERADIO_DATA_DIR=/data \
    HOMERADIO_VERSION=${HOMERADIO_VERSION}

# ffmpeg decodes files for the transition analysis (HOMERADIO_ANALYSIS=false turns it off)
RUN apk add --no-cache ffmpeg

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src ./src
COPY public ./public

# Runs as any UID the host chooses (TrueNAS apps default to 568:568);
# /data only has to be writable for that user.
RUN mkdir -p /data /music && chmod 0777 /data

USER 568:568
EXPOSE 8420
VOLUME ["/data"]
LABEL org.opencontainers.image.version=${HOMERADIO_VERSION}
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${HOMERADIO_PORT}/api/health" >/dev/null || exit 1
CMD ["node", "--disable-warning=ExperimentalWarning", "src/server.js"]
