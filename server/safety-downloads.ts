/** Whether a POSIX shell invocation reads its script from stdin (not `-c` or a script file operand). */
export function shellReadsStdin(args: string[]): boolean {
  let fromStdin = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--" || arg === "-") return fromStdin || index === args.length - 1;
    if (/^--[a-z-]+$/.test(arg)) {
      if (arg === "--version" || arg === "--help") return false;
      if (arg === "--rcfile" || arg === "--init-file") index++;
    } else if (/^[-+][A-Za-z]+$/.test(arg)) {
      if (arg[0] === "-" && arg.includes("c")) return false;
      if (arg[0] === "-" && arg.includes("s")) fromStdin = true;
      if (/[oO]$/.test(arg)) index++;
    } else return fromStdin;
  }
  return true;
}

export function curlWritesStdout(args: string[]): boolean {
  let hasOperand = false;
  let operandsOnly = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (operandsOnly || !/^-./.test(arg)) {
      hasOperand = true;
      continue;
    }
    if (arg === "--") {
      operandsOnly = true;
      continue;
    }
    if (arg === "-O" || arg === "--remote-name" || arg === "--remote-name-all" || arg === "-I" || arg === "--head") return false;
    if (arg === "--output") {
      if (args[++index] !== "-") return false;
      continue;
    }
    if (arg.startsWith("--output=")) {
      if (arg.slice("--output=".length) !== "-") return false;
      continue;
    }
    if (!arg.startsWith("--")) {
      for (let k = 1; k < arg.length; k++) {
        const flag = arg[k];
        if (flag === "O" || flag === "I") return false;
        if (flag === "o") {
          if ((arg.slice(k + 1) || args[++index]) !== "-") return false;
          break;
        }
        if ("AbcCdDeEFHKmPQrtTuUwXxyzY".includes(flag)) {
          if (k + 1 === arg.length) index++;
          break;
        }
      }
    }
  }
  return hasOperand;
}

export function wgetWritesStdout(args: string[]): boolean {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--") break;
    if (arg === "--output-document=-") return true;
    if (arg === "--output-document") return args[index + 1] === "-";
    if (arg.startsWith("-") && !arg.startsWith("--")) {
      const out = arg.indexOf("O", 1);
      if (out >= 0) {
        const target = arg.slice(out + 1) || args[index + 1];
        if (target === "-") return true;
      }
    }
  }
  return false;
}

export function fetchWritesStdout(args: string[]): boolean {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--") break;
    if (arg.startsWith("-") && !arg.startsWith("--")) {
      const out = arg.indexOf("o", 1);
      if (out >= 0) {
        const target = arg.slice(out + 1) || args[index + 1];
        if (target === "-") return true;
      }
    }
  }
  return false;
}
