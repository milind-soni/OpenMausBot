const EMAIL = /^[^\s@<>()[\]\\,;:"]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

/** An address the MausBot team's bug-report endpoint accepts, lower-cased, or nothing: a bad one would refuse the whole report. */
export function contactAddress(value: string | null | undefined): string | undefined {
  const email = value?.trim().toLowerCase() ?? "";
  return email.length <= 254 && EMAIL.test(email) ? email : undefined;
}
