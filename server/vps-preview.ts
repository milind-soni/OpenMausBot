import { CUA_EXECUTABLE, CUA_SOCKET, cuaExecArgs } from "./container-computer.ts";

/** Where the desktop image keeps its Python. Without Pillow there, the original PNG is sent. */
const PYTHON = "/opt/venv/bin/python";
const CAPTURE_SECONDS = 20;
const TO_JPEG = `import base64, io, sys
from PIL import Image
with Image.open(sys.argv[1]) as image:
    image.thumbnail((1280, 1280))
    output = io.BytesIO()
    image.convert("RGB").save(output, format="JPEG", quality=70)
sys.stdout.write(base64.b64encode(output.getvalue()).decode("ascii"))`;

const quote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;

/** One `docker exec` costs about ten round trips over SSH, so taking, shrinking, sending and deleting the picture share
 * one. The file is gone before the picture is sent: a link that dies then leaves nothing in the container. */
export function previewScript(driver = CUA_EXECUTABLE, socket = CUA_SOCKET, python = PYTHON): string {
  return [
    "shot=/tmp/openmausbot-vps-preview-$$.png",
    `trap 'rm -f "$shot"' EXIT`,
    `timeout -k 1 ${CAPTURE_SECONDS} ${quote(driver)} call get_desktop_state '{}' --socket ${quote(socket)} --screenshot-out-file "$shot" >/dev/null`,
    "code=$?",
    `[ "$code" -eq 124 ] && echo 'Cua Driver get_desktop_state timed out' >&2`,
    '[ "$code" -eq 0 ] || exit "$code"',
    `frame=$(${quote(python)} -I -c ${quote(TO_JPEG)} "$shot" 2>/dev/null || { base64 < "$shot" | tr -d '\\n'; })`,
    'rm -f "$shot"',
    `printf '%s' "$frame"`,
  ].join("\n");
}

export function previewArgs(container: string): string[] {
  return cuaExecArgs(["-c", previewScript()], { container, program: "/bin/sh" });
}
