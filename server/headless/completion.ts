import { basename } from "node:path";

import { EXIT, usageError } from "./args.ts";
import { didYouMean } from "./closest.ts";
import { SHELLS, type Shell } from "./complete.ts";
import type { VerbContext, VerbOutcome } from "./context.ts";
import { span } from "../terminal/style.ts";
import { BASE_THEME } from "../terminal/theme.ts";
import { decorated, view } from "./view.ts";

const ZSH = `#compdef openmausbot
_openmausbot() {
  local line width=0
  local -a found values shown
  found=("\${(@f)$("$words[1]" __complete zsh -- "\${(@)words[2,CURRENT-1]}" "$PREFIX" 2>/dev/null)}")
  case "$found[1]" in
    '') return 1 ;;
    :files) _files; return ;;
    :folders) _files -/; return ;;
  esac
  for line in $found; do
    values+=("\${line%%$'\\t'*}")
    (( \${#values[-1]} > width )) && width=\${#values[-1]}
  done
  for line in $found; do
    shown+=("\${(r:width+2:)\${line%%$'\\t'*}}\${line#*$'\\t'}")
  done
  compadd -U -l -d shown -a values
}
if [ "$funcstack[1]" = _openmausbot ]; then
  _openmausbot "$@"
else
  (( $+functions[compdef] )) || { autoload -Uz compinit && compinit; }
  compdef _openmausbot openmausbot
fi
`;

const BASH = `_openmausbot() {
  local line typed="\${COMP_WORDS[COMP_CWORD]}"
  COMPREPLY=()
  while IFS= read -r line; do
    case "$line" in
      :files) COMPREPLY=($(compgen -f -- "$typed")); return ;;
      :folders) COMPREPLY=($(compgen -d -- "$typed")); return ;;
    esac
    COMPREPLY+=("\${line%%$'\\t'*}")
  done < <("\${COMP_WORDS[0]}" __complete bash -- "\${COMP_WORDS[@]:1:COMP_CWORD}" 2>/dev/null)
}
complete -F _openmausbot openmausbot
`;

const FISH = `function __openmausbot_offers
    set -l words (commandline -opc)
    set -l typed (string unescape -- (commandline -ct))
    set -l found ($words[1] __complete fish -- $words[2..-1] "$typed" 2>/dev/null)
    switch "$found[1]"
        case ':files' ':folders'
            __fish_complete_path "$typed"
        case '*'
            printf '%s\\n' $found
    end
end
complete -c openmausbot -f -a '(__openmausbot_offers)'
`;

const POWERSHELL = `Register-ArgumentCompleter -Native -CommandName openmausbot -ScriptBlock {
    param($typed, $line, $cursor)
    $words = @($line.CommandElements | Select-Object -Skip 1 | Where-Object { $_.Extent.StartOffset -lt $cursor } | ForEach-Object {
        if ($_ -is [System.Management.Automation.Language.StringConstantExpressionAst]) { $_.Value } else { $_.Extent.Text }
    })
    $count = if ($typed) { $words.Count } else { $words.Count + 1 }
    openmausbot __complete powershell $count -- @words 2>$null | Where-Object { $_ -notlike ':*' } | ForEach-Object {
        $value, $about = $_ -split "\`t", 2
        $text = if ($value -match '^[\\w./:-]+$') { $value } else { "'" + $value.Replace("'", "''") + "'" }
        [System.Management.Automation.CompletionResult]::new($text, $value, 'ParameterValue', $(if ($about) { $about } else { $value }))
    }
}
`;

const SCRIPTS: Record<Shell, string> = { zsh: ZSH, bash: BASH, fish: FISH, powershell: POWERSHELL };

const TURN_ON: Record<Shell, { line: string; file: string }> = {
  zsh: { line: "source <(openmausbot completion zsh)", file: "~/.zshrc" },
  // The bash of macOS cannot read a script from <( ).
  bash: { line: 'eval "$(openmausbot completion bash)"', file: "~/.bashrc" },
  fish: { line: "openmausbot completion fish | source", file: "~/.config/fish/config.fish" },
  powershell: { line: "openmausbot completion powershell | Out-String | Invoke-Expression", file: "$PROFILE" },
};

const isShell = (name: string | undefined): name is Shell => (SHELLS as readonly string[]).includes(name ?? "");

/** The script for a shell; without one named, how to turn it on in the shell this runs in. */
export async function completionVerb(ctx: VerbContext): Promise<VerbOutcome> {
  const wanted = ctx.positionals[0]?.trim().toLowerCase();
  if (wanted !== undefined) {
    if (!isShell(wanted)) throw usageError(`there is no completion for ${wanted}`, didYouMean(wanted, SHELLS, `openmausbot completion takes one of: ${SHELLS.join(", ")}`));
    const script = SCRIPTS[wanted];
    ctx.io.out(ctx.output.json ? JSON.stringify({ shell: wanted, script }, null, 2) : script.trimEnd());
    return { result: { shell: wanted, script }, exitCode: EXIT.done, human: [], printed: true };
  }
  const here = basename(ctx.env.SHELL ?? "");
  const shell = isShell(here) ? here : process.platform === "win32" ? "powershell" : "zsh";
  const { line, file } = TURN_ON[shell];
  const others = `Other shells: ${SHELLS.filter((name) => name !== shell).map((name) => `openmausbot completion ${name}`).join(", ")}`;
  return {
    result: { shell, line, file }, exitCode: EXIT.done, human: [`Add this line to ${file}, then open a new terminal:`, "", `  ${line}`, "", others],
    view: view({ line, file, others }, (of, terminal) => [
      ...decorated([`Add this line to ${of.file}, then open a new terminal.`], terminal.columns()), [], [span(`   ${of.line}`, BASE_THEME.accent)], [], ...decorated([of.others], terminal.columns())]),
  };
}
