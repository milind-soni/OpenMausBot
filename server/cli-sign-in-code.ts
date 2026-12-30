import type { CliIo } from "./cli.ts";

/** Emails a sign-in code and asks for it; null when none can be entered. Over the send limit, a code emailed earlier still signs in. */
export async function askForSignInCode(account: { requestCode(email: string): Promise<unknown> }, email: string, io: CliIo): Promise<string | null> {
  let question = `Enter the 8-digit code we emailed to ${email}: `;
  try {
    await account.requestCode(email);
  } catch (error) {
    const refusal = error as Error & { cause?: { status?: number } };
    io.error(`could not send a sign-in code: ${refusal.message}`);
    if (refusal.cause?.status !== 429) return null;
    question = `If you already have an 8-digit code for ${email}, enter it: `;
  }
  return (await io.ask(question)).trim();
}
