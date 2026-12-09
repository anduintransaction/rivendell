import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { DeployStep, WaitStep } from "./common";
import { Context } from "./context";
import { ModuleGraph } from "./graph";
import { Module } from "./module";
import { Planner } from "./planner";
import { KubeRunner, Runner } from "./runner";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

class RecordingRunner extends Runner {
  events: string[] = [];
  aborted = false;

  constructor(
    private waitMillis: Record<string, number> = {},
    private failingDeploy?: string,
  ) {
    super();
  }

  async wait(step: WaitStep) {
    this.events.push(`wait ${step.wait.name} start`);
    await sleep(this.waitMillis[step.wait.name] ?? 0);
    this.events.push(`wait ${step.wait.name} end`);
  }

  async deploy(step: DeployStep) {
    const name = step.object.metadata?.name;
    if (name === this.failingDeploy) throw new Error(`deploy ${name} failed`);
    this.events.push(`deploy ${name}`);
  }

  override abort() {
    this.aborted = true;
  }
}

function mod(name: string, deps: string[] = [], waits: string[] = []) {
  return new Module(name, {
    deps,
    waits: waits.map((wait) => ({ kind: "job", name: wait })),
    generator: () =>
      Promise.resolve([{ apiVersion: "v1", kind: "ConfigMap", metadata: { name } }]),
  });
}

const planner = new Planner(new Context("test"));

describe("runGraph", () => {
  test("a slow wait holds back only the modules that depend on it", async () => {
    const runner = new RecordingRunner({ "slow-job": 100 });
    const graph = ModuleGraph.resolve(
      mod("base"),
      mod("slow", ["base"], ["slow-job"]),
      mod("fast", ["base"]),
      mod("fast-child", ["fast"]),
    );
    await runner.runGraph(graph, planner);
    expect(runner.events.indexOf("deploy fast-child")).toBeLessThan(runner.events.indexOf("wait slow-job end"));
    expect(runner.events.indexOf("deploy slow")).toBeGreaterThan(runner.events.indexOf("wait slow-job end"));
  });

  test("a module starts only once every dependency has finished", async () => {
    const runner = new RecordingRunner({ "a-job": 60, "b-job": 10 });
    const graph = ModuleGraph.resolve(mod("a", [], ["a-job"]), mod("b", [], ["b-job"]), mod("c", ["a", "b"]));
    await runner.runGraph(graph, planner);
    const c = runner.events.indexOf("deploy c");
    expect(c).toBeGreaterThan(runner.events.indexOf("deploy a"));
    expect(c).toBeGreaterThan(runner.events.indexOf("deploy b"));
  });

  test("a module several modules depend on runs once", async () => {
    const runner = new RecordingRunner();
    const graph = ModuleGraph.resolve(
      mod("root"),
      mod("left", ["root"]),
      mod("right", ["root"]),
      mod("join", ["left", "right"]),
    );
    await runner.runGraph(graph, planner);
    expect(runner.events.filter((e) => e === "deploy root")).toHaveLength(1);
    expect(runner.events.filter((e) => e === "deploy join")).toHaveLength(1);
  });

  test("the first failure rejects the run and aborts what is still running", async () => {
    const runner = new RecordingRunner({ "slow-job": 100 }, "bad");
    const graph = ModuleGraph.resolve(mod("slow", [], ["slow-job"]), mod("bad"));
    expect(runner.runGraph(graph, planner)).rejects.toThrow("deploy bad failed");
    await sleep(10);
    expect(runner.aborted).toBe(true);
  });
});

describe("KubeRunner", () => {
  let dir: string;
  let kubectl: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "rivendell-kubectl-"));
    kubectl = KubeRunner.KUBECTL_BIN;
  });

  afterEach(() => {
    KubeRunner.KUBECTL_BIN = kubectl;
    rmSync(dir, { recursive: true, force: true });
  });

  // A child process does not see process.env changes under bun, so the stand-in's behaviour is in its script.
  function fakeKubectl(seconds: number, exitCode = 0) {
    KubeRunner.KUBECTL_BIN = join(dir, "kubectl");
    writeFileSync(KubeRunner.KUBECTL_BIN, `#!/bin/sh\nsleep ${seconds}\nexit ${exitCode}\n`);
    chmodSync(KubeRunner.KUBECTL_BIN, 0o755);
  }

  const rollout = (name: string): WaitStep => ({ type: "wait", module: name, wait: { kind: "deployment", name } });

  test("waits on different modules run at the same time", async () => {
    fakeKubectl(0.5);
    const runner = new KubeRunner();
    const started = Date.now();
    await Promise.all([runner.wait(rollout("a")), runner.wait(rollout("b"))]);
    expect(Date.now() - started).toBeLessThan(900);
  });

  test("a failing kubectl rejects its step", async () => {
    fakeKubectl(0, 1);
    expect(new KubeRunner().wait(rollout("a"))).rejects.toThrow("exited with 1");
  });

  test("abort stops a kubectl that is still running", async () => {
    fakeKubectl(10);
    const runner = new KubeRunner();
    const started = Date.now();
    const waiting = runner.wait(rollout("a"));
    await sleep(100);
    runner.abort();
    await waiting.catch(() => {});
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
