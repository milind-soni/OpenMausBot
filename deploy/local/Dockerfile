ARG BASE_IMAGE=ghcr.io/milind-soni/openmausbot:latest
FROM ${BASE_IMAGE}
USER root
ARG ENGINES="@anthropic-ai/claude-code @openai/codex"
RUN if [ -n "$ENGINES" ]; then npm install -g $ENGINES; fi
# BOT_BROWSER=brave installs Brave and starts bots on it; Settings can still switch back.
ARG BOT_BROWSER=""
RUN case "$BOT_BROWSER" in \
       "") ;; \
       brave) grep -rqs OMB_BOT_BROWSER /app/dist-server \
           || { echo "This base image is from before Brave could be chosen: build a newer one and name it in OMB_BASE_IMAGE" >&2; exit 1; }; \
         curl -fsSLo /usr/share/keyrings/brave-browser-archive-keyring.gpg https://brave-browser-apt-release.s3.brave.com/brave-browser-archive-keyring.gpg \
         && echo "deb [signed-by=/usr/share/keyrings/brave-browser-archive-keyring.gpg] https://brave-browser-apt-release.s3.brave.com/ stable main" > /etc/apt/sources.list.d/brave-browser-release.list \
         && apt-get update && apt-get install -y --no-install-recommends brave-browser && rm -rf /var/lib/apt/lists/* \
         && test -x /opt/brave.com/brave/brave ;; \
       *) echo "BOT_BROWSER takes brave or nothing, not $BOT_BROWSER" >&2; exit 1 ;; \
     esac
ENV OMB_BOT_BROWSER=$BOT_BROWSER
# BROWSER_GPU=1 (or auto/gl/vulkan) installs GLVND/EGL/GLES/Vulkan loaders and Mesa DRI/Vulkan drivers for Linux GPU passthrough.
ARG BROWSER_GPU=""
RUN case "$BROWSER_GPU" in \
       ""|0|off|false) ;; \
       1|true|yes|on|auto|gl|egl|vaapi|vulkan) apt-get update \
         && apt-get install -y --no-install-recommends libgl1 libegl1 libgles2 libgl1-mesa-dri libvulkan1 mesa-vulkan-drivers \
         && rm -rf /var/lib/apt/lists/* ;; \
       *) echo "BROWSER_GPU takes 1, auto, gl, vulkan, off, or nothing, not $BROWSER_GPU" >&2; exit 1 ;; \
     esac
ENV OMB_BROWSER_GPU=$BROWSER_GPU
USER maus
