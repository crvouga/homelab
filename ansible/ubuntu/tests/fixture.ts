/** Pure setup decisions for the disposable VM runner. No machine is contacted. */
export interface VmHost {
  platform: string;
  architecture: string;
  bun: string;
  pinnedBun: string;
  docker: boolean;
  git: boolean;
  kvm: boolean;
}

export function hostFixtureProblem(host: VmHost): string | undefined {
  if (host.platform !== 'linux' || host.architecture !== 'x64')
    return 'The VM fixture needs Linux amd64.';
  if (host.bun !== host.pinnedBun)
    return `The VM fixture needs Bun ${host.pinnedBun}; found ${host.bun}.`;
  if (!host.docker)
    return 'The VM fixture cannot reach Docker. Check tool resolution (including mise shims) and the Docker engine.';
  if (!host.git) return 'The VM fixture cannot run Git.';
  if (!host.kvm) return 'The VM fixture needs readable and writable /dev/kvm.';
  return undefined;
}

export function vmContainerArguments(input: {
  workspace: string;
  artifacts: string;
  verification: string;
  image: string;
  mode: 'baseline' | 'bootstrap';
  bootstrap?: string;
  desktop?: boolean;
  /** Run the load soak test of this many seconds instead of the rest of the baseline run. */
  soakSeconds?: number;
}): string[] {
  const mounts = [
    `${input.workspace}:/workspace:ro`,
    `${input.artifacts}:/artifacts`,
    `${input.verification}:/verification:ro`,
    ...(input.bootstrap ? [`${input.bootstrap}:/bootstrap:ro`] : []),
  ];
  return [
    'create',
    '--device',
    '/dev/kvm',
    '--entrypoint',
    'python3',
    '-e',
    `HOMELAB_VM_MODE=${input.mode}`,
    ...(input.desktop ? ['-e', 'FLEET_TEST_DESKTOP=1'] : []),
    ...(input.soakSeconds
      ? ['-e', `FLEET_SOAK_SECONDS=${input.soakSeconds}`]
      : []),
    ...mounts.flatMap((mount) => ['-v', mount]),
    input.image,
    '/workspace/ansible/ubuntu/tests/vm.py',
  ];
}
