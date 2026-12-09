import { ChildProcess, execFileSync, spawn } from "child_process";
import chalk from "chalk";
import { DeployStep, Plan, WaitStep } from "./common";
import { ModuleGraph } from "./graph";
import { Planner } from "./planner";
import { toK8sYaml } from "./utils";

export interface WaitRunner {
  wait(step: WaitStep): Promise<void>;
}

export interface DeployRunner {
  deploy(step: DeployStep): Promise<void>;
}

export abstract class Runner implements WaitRunner, DeployRunner {
  abstract wait(_: WaitStep): Promise<void>;
  abstract deploy(_: DeployStep): Promise<void>;

  async run(plan: Plan) {
    console.log("# Execution");
    await this.runSteps(plan);
  }

  // Each module starts once every module it depends on has finished, so a wait holds back only its dependents.
  async runGraph(graph: ModuleGraph, planner: Planner) {
    console.log("# Execution");
    const runs: Record<string, Promise<void>> = {};
    const runModule = (name: string): Promise<void> =>
      (runs[name] ??= Promise.all(graph.modules[name].deps.map(runModule)).then(async () =>
        this.runSteps(await planner.toPlan(graph.modules[name]))
      ));
    try {
      await Promise.all(Object.keys(graph.modules).map(runModule));
    } catch (err) {
      this.abort();
      throw err;
    }
  }

  abort() {}

  private async runSteps(plan: Plan) {
    for (const step of plan) {
      switch (step.type) {
        case "wait": {
          const msg =
            `Started to wait for "${step.wait.kind}/${step.wait.name}" in module "${step.module}"`;
          console.log(chalk.yellow(msg));
          await this.wait(step);
          console.log(chalk.green(`====> Success: waited for "${step.wait.kind}/${step.wait.name}"`));
          break;
        }

        case "deploy": {
          const msg =
            `Started to deploy "${step.object.kind}/${step.object.metadata?.name}" in module "${step.module}"`;
          console.log(chalk.blue(msg));
          await this.deploy(step);
          console.log(chalk.green(`====> Success: deployed "${step.object.kind}/${step.object.metadata?.name}"`));
          break;
        }
      }
    }
  }
}

export class NoopRunner extends Runner {
  wait(_: WaitStep): Promise<void> {
    return Promise.resolve();
  }
  deploy(_: DeployStep): Promise<void> {
    return Promise.resolve();
  }
}

export class KubeRunner extends Runner {
  kubeCtx: string;
  namespace: string;

  static KUBECTL_BIN = "kubectl";

  private running = new Set<ChildProcess>();

  constructor(
    kubeCtx: string = "",
    namespace: string = "default",
  ) {
    super();
    this.kubeCtx = kubeCtx;
    this.namespace = namespace;
  }

  commonArgs() {
    const args = [];
    if (this.kubeCtx !== "") args.push(`--context=${this.kubeCtx}`);
    if (this.namespace !== "") args.push(`--namespace=${this.namespace}`);
    return args;
  }

  private spawnKubectl(args: string[], input?: string): ChildProcess {
    const child = spawn(KubeRunner.KUBECTL_BIN, args, {
      stdio: [input === undefined ? "ignore" : "pipe", "inherit", "inherit"],
    });
    this.running.add(child);
    child.on("exit", () => this.running.delete(child));
    if (input !== undefined) child.stdin?.end(input);
    return child;
  }

  private kubectl(args: string[], input?: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const child = this.spawnKubectl(args, input);
      child.on("error", reject);
      child.on("exit", (exitCode) => {
        if (exitCode === 0) resolve();
        else reject(new Error(`kubectl ${args.join(" ")} exited with ${exitCode}`));
      });
    });
  }

  override abort() {
    for (const child of this.running) child.kill();
  }

  async waitForJob(name: string, timeout: number = 300) {
    const args = [...this.commonArgs(), "wait"];
    args.push(`--timeout=${timeout}s`);

    // try to wait for both condition
    const children: ChildProcess[] = [];
    return new Promise<void>((resolve, reject) => {
      const completeArgs = [...args, "--for=condition=complete", `job/${name}`];
      const c1 = this.spawnKubectl(completeArgs);
      c1.on("exit", (exitCode) => {
        if (exitCode === 0) {
          resolve();
        } else {
          reject(`job "${name}" failed`);
        }
      });
      children.push(c1);

      const failedArgs = [...args, "--for=condition=failed", `job/${name}`];
      const c2 = this.spawnKubectl(failedArgs);
      c2.on("exit", (exitCode) => {
        if (exitCode === 0) {
          reject(`job "${name}" failed`);
        } else {
          resolve();
        }
      });
      children.push(c2);
    }).finally(() => {
      children.forEach((p) => {
        if (p.exitCode === null) p.kill();
      });
    });
  }

  waitForRollout(name: string, kind: string, timeout: number = 300) {
    const args = [...this.commonArgs(), "rollout", "status"];
    args.push(`--timeout=${timeout}s`);
    args.push(`${kind}/${name}`);
    return this.kubectl(args);
  }

  waitForFdbCluster(name: string, timeout: number = 300) {
    const args = [...this.commonArgs(), "wait"];
    args.push(`--timeout=${timeout}s`);
    args.push(`--for=jsonpath={.status.health.available}=true`);
    args.push(`foundationdbclusters/${name}`);
    return this.kubectl(args);
  }

  waitForDoriscluster(name: string, timeout: number = 300) {
    const args = [...this.commonArgs(), "wait"];
    args.push(`--timeout=${timeout}s`);
    args.push(`--for=jsonpath={.status.clusterHealth.health}=green`);
    args.push(`dorisdisaggregatedclusters/${name}`);
    return this.kubectl(args);
  }

  async wait(w: WaitStep) {
    switch (w.wait.kind.toLowerCase()) {
      case "job": {
        await this.waitForJob(w.wait.name, w.wait.timeout);
        break;
      }

      case "deployment":
      case "statefulset": {
        await this.waitForRollout(w.wait.name, w.wait.kind, w.wait.timeout);
        break;
      }

      case "foundationdbcluster":
      case "foundationdbclusters": {
        await this.waitForFdbCluster(w.wait.name, w.wait.timeout);
        break;
      }

      case "dorisdisaggregatedcluster":
      case "dorisdisaggregatedclusters":
        await this.waitForDoriscluster(w.wait.name, w.wait.timeout);
        break;

      default: {
        const msg =
          `Dont know how to wait on object kind "${w.wait.kind}. Skipping"`;
        console.log(chalk.magenta(msg));
        break;
      }
    }
  }

  deleteJob(name: string) {
    const args = this.commonArgs();
    args.push("delete", "jobs", name, "--ignore-not-found");
    return this.kubectl(args);
  }

  async deploy(step: DeployStep) {
    if (step.object.kind.toLowerCase() === "job") {
      await this.deleteJob(step.object.metadata?.name!);
    }

    const args = this.commonArgs();
    args.push("apply", "-f", "-");
    await this.kubectl(args, toK8sYaml(step.object));
  }
}

export class KubeDryrunRunner extends KubeRunner {
  override async wait(_: WaitStep): Promise<void> {
    return Promise.resolve();
  }

  override async deploy(step: DeployStep) {
    if (step.object.kind.toLowerCase() === "job") {
      await this.deleteJob(step.object.metadata?.name!);
    }

    const args = this.commonArgs();
    args.push("apply", "--dry-run=server", "-f", "-");
    const manifest = toK8sYaml(step.object);
    execFileSync(KubeRunner.KUBECTL_BIN, args, {
      input: manifest,
      stdio: ["pipe", "inherit", "inherit"],
    });
  }
}

export class KubeDiffRunner extends KubeRunner {
  override async wait(_: WaitStep): Promise<void> {
    return Promise.resolve();
  }

  override async deploy(step: DeployStep) {
    if (step.object.kind.toLowerCase() === "job") {
      // skip
      return;
    }

    const args = this.commonArgs();
    args.push("diff", "-f", "-");
    const manifest = toK8sYaml(step.object);
    try {
      execFileSync(KubeRunner.KUBECTL_BIN, args, {
        input: manifest,
        stdio: ["pipe", "inherit", "inherit"],
      });
    } catch (err) { /* kubectl diff always throw error */ }
  }
}
