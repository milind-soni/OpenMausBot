/** An engine and one of its models. `instanceId` is the routing key. */
export interface RanOn {
  instanceId: string;
  model: string;
}

export interface ModelSwitchFields {
  /** A bot's reply in its own thread: what the finished turn ran on. Absent on a quick reply (`quickModel`). */
  ranOn?: RanOn;
  /** On a reply whose model is not the previous reply's: both of them. The change starts at the message this reply answers. */
  modelSwitch?: { from: RanOn; to: RanOn };
}
