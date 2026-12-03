// Everything the agent does is published here; the console streams it (SSE) and the HCS log records the parts that matter.
import { EventEmitter } from "node:events";

export interface AgentEvent {
  id: number;
  at: number;
  lane: string; // which request or process: a buyer handle, "keeper", "book"
  kind: string; // received | model | research | check | backtest | price | decision | x402 | bind | hcs | keeper | rescue | payout | error | info
  title: string;
  detail?: unknown;
  link?: string;
  chain?: "hedera" | "base-fork" | "base-sepolia";
}

const emitter = new EventEmitter();
emitter.setMaxListeners(100);
const history: AgentEvent[] = [];
let seq = 0;

export function publish(e: Omit<AgentEvent, "id" | "at"> & { at?: number }): AgentEvent {
  const ev = { id: ++seq, at: e.at ?? Date.now(), ...e } as AgentEvent;
  history.push(ev);
  if (history.length > 5000) history.shift();
  emitter.emit("event", ev);
  return ev;
}

export function subscribe(fn: (e: AgentEvent) => void): () => void {
  emitter.on("event", fn);
  return () => emitter.off("event", fn);
}

export const past = () => history.slice();
