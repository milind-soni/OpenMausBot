#!/usr/bin/env bash
# Boat's CI image has the coding agents, bubblewrap and ffmpeg, which GitHub's Ubuntu 24.04 image lacks. The server
# starts an engine it finds on PATH (Hermes then downloads its own Python, Node and tools into each test's home), a Team
# Cloud runs its turns in a box wherever bwrap works, and ffprobe 6.1 counts an MP3's encoder padding into its length.
set -euo pipefail
sudo rm -f /usr/bin/bwrap /usr/local/bin/{agent,claude,codex,cua-driver,cursor-agent,hermes,hermes-acp,hermes-agent,kimi,openclaw,opencode,pi,prime-agent,vibe,vibe-acp}
mapfile -t media < <(type -ap ffmpeg ffprobe || true)
if ((${#media[@]})); then sudo rm -f "${media[@]}"; fi
