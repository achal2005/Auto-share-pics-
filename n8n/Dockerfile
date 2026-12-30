# n8n + the tools the workflows need: ffmpeg (video keyframes), exifreader
# (photo timestamps) and heic-convert (iPhone photos). Baked in so a boot
# without internet can't silently lose them.
FROM mwader/static-ffmpeg:7.1.1 AS ffmpeg

FROM docker.n8n.io/n8nio/n8n:1.123.113
USER root
COPY --from=ffmpeg /ffmpeg /usr/local/bin/ffmpeg
RUN npm install -g --ignore-scripts --no-audit --no-fund exifreader@4.60.1 heic-convert@2.1.0
USER node
