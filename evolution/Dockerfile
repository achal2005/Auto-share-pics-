# Evolution API (the WhatsApp gateway) with a fix for running under WSL2.
# v2.2.0 can pair but not send: WhatsApp answers its key request with "bad-request".
# 2.4+ refuses to run without registering a licence, so stay on 2.3.x.
FROM evoapicloud/evolution-api:v2.3.8

# Tini for proper signal handling (avoids zombie node processes on restart)
USER root
RUN apk add --no-cache tini ca-certificates tzdata ffmpeg && update-ca-certificates

# Loaded before anything else on every node start. See the file for why.
COPY evolution/patch.cjs /evolution/patch.cjs
RUN chmod 0444 /evolution/patch.cjs
ENV NODE_OPTIONS="--require=/evolution/patch.cjs"

# The WhatsApp Web version is not set here: Evolution looks it up on every connect.
ENV CONFIG_SESSION_PHONE_CLIENT="Evolution API"
ENV CONFIG_SESSION_PHONE_NAME="Chrome"

# Evolution reports usage to its makers by default.
ENV TELEMETRY_ENABLED="false"

# Point @ffmpeg-installer/ffmpeg to the system binary installed via apk.
# Without this, it uses os.platform() detection which may look for wrong paths.
ENV FFMPEG_PATH="/usr/bin/ffmpeg"
ENV FFPROBE_PATH="/usr/bin/ffprobe"

# Tini forwards signals. db push creates or updates Evolution's tables.
ENTRYPOINT ["/sbin/tini", "-g", "--"]
CMD ["sh", "-c", "cd /evolution && npx prisma db push --schema=prisma/postgresql-schema.prisma --skip-generate && exec npm run start:prod"]
