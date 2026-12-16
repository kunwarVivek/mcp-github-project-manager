import { afterEach, describe, expect, it } from "vitest";
import { AgentDeregisteredEvent, AgentHeartbeatEvent } from "../../../../domain/events/AgentEvents";
import { domainEventBus } from "../../../../domain/events/DomainEventBus";
import {
  bridgeAgentBusToEventStream,
  HEARTBEAT_COALESCE_WINDOW_MS,
} from "../../../../infrastructure/events/AgentBusBridge";
import type { DomainEventInput } from "../../../../infrastructure/events/DomainEventPublisher";
import { traceContext } from "../../../../infrastructure/observability/CorrelationContext";

const beat = (agentId: string) => AgentHeartbeatEvent.create({ agentId, status: "working" });

describe("bridgeAgentBusToEventStream", () => {
  let stop: (() => void) | undefined;
  afterEach(() => stop?.());

  function bridge(now: () => number = Date.now) {
    const published: DomainEventInput[] = [];
    stop = bridgeAgentBusToEventStream({
      bus: domainEventBus,
      publish: async (input) => {
        published.push(input);
      },
      now,
    });
    return published;
  }

  it("publishes one heartbeat per agent per window", () => {
    let clock = 1_000_000;
    const published = bridge(() => clock);

    domainEventBus.publish(beat("a1"));
    domainEventBus.publish(beat("a1"));
    domainEventBus.publish(beat("a2"));
    clock += HEARTBEAT_COALESCE_WINDOW_MS - 1;
    domainEventBus.publish(beat("a1"));
    clock += 1;
    domainEventBus.publish(beat("a1"));

    expect(published.map((p) => [p.kind, p.resourceId])).toEqual([
      ["agent.heartbeat", "a1"],
      ["agent.heartbeat", "a2"],
      ["agent.heartbeat", "a1"],
    ]);
  });

  it("does not repeat what a tool call already announced as mutation.completed", () => {
    const published = bridge();

    traceContext.run(
      { correlationId: "c1", startTime: Date.now(), operation: "agent_work" },
      () => {
        domainEventBus.publish(beat("a1"));
        domainEventBus.publish(
          AgentDeregisteredEvent.create({ agentId: "a1", agentName: "w", reason: "deregistered" })
        );
      }
    );

    expect(published).toEqual([]);
  });

  it("bridges a deregistration that no tool call caused, and never coalesces it", () => {
    const published = bridge();

    for (const agentId of ["a1", "a1"]) {
      domainEventBus.publish(
        AgentDeregisteredEvent.create({ agentId, agentName: "worker", reason: "stale" })
      );
    }

    expect(published).toHaveLength(2);
    expect(published[0]).toMatchObject({
      kind: "agent.deregistered",
      resourceId: "a1",
      source: "system",
      data: { agentId: "a1", agentName: "worker", reason: "stale" },
    });
  });

  it("stops bridging once unsubscribed", () => {
    const published = bridge();
    stop?.();
    stop = undefined;

    domainEventBus.publish(beat("a9"));

    expect(published).toEqual([]);
  });
});
