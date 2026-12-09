/** Teach a skill: records the screen from the notch until Stop, and gives back the steps as images to attach. Empty when
 * nothing was recorded, Screen Recording is not allowed yet, or this desktop does not record. */
export async function taughtSteps(botId: string): Promise<File[]> {
  const steps = (await window.ogb?.teach?.start(botId)) ?? [];
  return steps.map((bytes, i) => new File([bytes as Uint8Array<ArrayBuffer>], `step-${i + 1}.jpg`, { type: "image/jpeg" }));
}
