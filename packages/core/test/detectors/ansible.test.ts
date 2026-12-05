import picomatch from 'picomatch';
import { describe, expect, it } from 'vitest';
import { allDetectors } from '../../src/detectors/index.js';

const run = (path: string, text: string, files: Record<string, string> = {}) =>
  allDetectors.filter(d => d.id === 'ansible' && picomatch.isMatch(path, d.globs, { dot: true }))
    .flatMap(d => d.detect({ path, text }, { readFile: (p) => files[p], listDir: (dir) => Object.keys(files).filter(f => f.startsWith(dir ? `${dir}/` : '') && !f.slice(dir ? dir.length + 1 : 0).includes('/')).map(f => f.slice(f.lastIndexOf('/') + 1)) }));

describe('ansible', () => {
  it('role task file by path convention, FQCN module', () => {
    const text = [
      '- name: db',
      '  amazon.aws.rds_instance:',
      '    engine: postgres',
      '    engine_version: "13.7"',
    ].join('\n');
    const f = run('roles/db/tasks/main.yml', text);
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ detector: 'ansible', product: 'amazon-rds-postgresql', version: '13', source: 'iac', file: 'roles/db/tasks/main.yml' });
    expect(f[0]!.range.start.line).toBe(3);
    expect(f[0]!.context).toContain('amazon.aws.rds_instance');
  });
  it('short module names and other tables', () => {
    const text = [
      '- hosts: all',
      '  tasks:',
      '    - eks_cluster: { name: k, version: "1.27" }',
      '    - amazon.aws.lambda:',
      '        runtime: python3.8',
      '    - azure.azcollection.azure_rm_webapp:',
      '        frameworks:',
      '          - name: node',
      '            version: "16-lts"',
    ].join('\n');
    expect(run('playbook.yml', text).map(f => [f.product, f.version])).toEqual([['amazon-eks', '1.27'], ['aws-lambda', 'python3.8'], ['nodejs', '16']]);
  });
  it('ignores non-Ansible yaml outside conventions', () => {
    const text = '- name: x\n  rds_instance:\n    engine: postgres\n    engine_version: "13"\n';
    expect(run('config/other.yml', text)).toEqual([]);
    expect(run('config/other.yml', text, { 'config/ansible.cfg': '' })).toEqual([]);
    expect(run('config/other.yml', '- hosts: all\n  tasks:\n    - rds_instance: { engine: postgres, engine_version: "13" }\n')).toEqual([]);
  });
  it('content-sniffs a playbook under a directory with ansible.cfg', () => {
    const text = '- hosts: db\n  tasks:\n    - amazon.aws.rds_instance:\n        engine: postgres\n        engine_version: "12"\n';
    expect(run('ops/deploy.yml', text, { 'ansible.cfg': '[defaults]' }).map(f => f.version)).toEqual(['12']);
    expect(run('ops/deploy.yml', text)).toEqual([]);
    const fq = '- name: t\n  amazon.aws.lambda:\n    runtime: nodejs16.x\n';
    expect(run('ops/t.yml', fq, { 'ops/ansible.cfg': '' }).map(f => f.product)).toEqual(['aws-lambda']);
  });
  it('resolves variables: defaults < group_vars < play vars < role vars < task vars', () => {
    const task = [
      '- amazon.aws.rds_instance:',
      '    engine: postgres',
      '    engine_version: "{{ pg_version }}"',
    ].join('\n');
    const files = { 'roles/db/defaults/main.yml': 'pg_version: "11"\n' };
    const a = run('roles/db/tasks/main.yml', task, files);
    expect(a.map(f => [f.version, f.file, f.range.start.line, f.anchor?.range.start.line])).toEqual([['11', 'roles/db/defaults/main.yml', 0, 2]]);
    expect(a[0]!.context).toContain('(roles/db/defaults/main.yml)');
    const b = run('roles/db/tasks/main.yml', task, { ...files, 'roles/db/vars/main.yml': '---\npg_version: 14\n' });
    expect(b.map(f => [f.version, f.file, f.range.start.line])).toEqual([['14', 'roles/db/vars/main.yml', 1]]);
    const g = run('roles/db/tasks/main.yml', task, { ...files, 'group_vars/all.yml': 'pg_version: "12"\n' });
    expect(g.map(f => f.version)).toEqual(['12']);
    const tv = task.replace('- amazon.aws.rds_instance:', '- vars: { pg_version: "15" }\n  amazon.aws.rds_instance:');
    expect(run('roles/db/tasks/main.yml', tv, { ...files, 'roles/db/vars/main.yml': 'pg_version: 14\n' }).map(f => f.version)).toEqual(['15']);
    const play = '- hosts: all\n  vars:\n    pg_version: "10"\n  tasks:\n' + task.split('\n').map(l => '    ' + l).join('\n') + '\n';
    expect(run('site.yml', play).map(f => [f.version, f.range.start.line])).toEqual([['10', 2]]);
  });
  it('default() filter and unresolved variables', () => {
    const t = (v: string) => `- amazon.aws.rds_instance:\n    engine: postgres\n    engine_version: "${v}"\n`;
    const f = run('roles/db/tasks/main.yml', t("{{ pg_version | default('13') }}"));
    expect(f.map(x => [x.version, x.range.start.line])).toEqual([['13', 2]]);
    expect(run('roles/db/tasks/main.yml', t('{{ pg_version }}'))).toEqual([]);
    expect(run('roles/db/tasks/main.yml', t("{{ lookup('env','X') }}"))).toEqual([]);
  });
  it('docker, podman and docker_image images; k8s definition images', () => {
    const text = [
      '- community.docker.docker_container:',
      '    name: db',
      '    image: postgres:12',
      '- containers.podman.podman_container:',
      '    image: redis:6.2',
      '- docker_image:',
      '    name: node',
      '    tag: "16"',
      '- kubernetes.core.k8s:',
      '    definition:',
      '      kind: Pod',
      '      spec:',
      '        containers:',
      '          - image: python:3.8',
    ].join('\n');
    const f = run('playbooks/images.yml', text);
    expect(f.map(x => [x.name, x.version, x.range.start.line])).toEqual([
      ['postgres', '12', 2], ['redis', '6.2', 4], ['node', '16', 7], ['python', '3.8', 13]]);
  });
  it('meta/runtime.yml requires_ansible maps to ansible-core', () => {
    const f = run('meta/runtime.yml', '---\nrequires_ansible: ">=2.14"\n');
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ product: 'ansible-core', version: '2.14', rawVersion: '>=2.14' });
    expect(f[0]!.range.start.line).toBe(1);
  });
  const task = '- amazon.aws.rds_instance:\n    engine: postgres\n    engine_version: "{{ pg_version }}"\n';
  it('group_vars/all directory form, .yaml variants, nearest ancestor wins', () => {
    const p = 'ops/roles/db/tasks/main.yml';
    expect(run(p, task, { 'ops/group_vars/all/db.yml': 'pg_version: "12"\n' }).map(f => f.version)).toEqual(['12']);
    expect(run(p, task, { 'ops/group_vars/all/db.yaml': 'pg_version: "13"\n' }).map(f => f.version)).toEqual(['13']);
    expect(run(p, task, { 'ops/group_vars/all.yaml': 'pg_version: "14"\n' }).map(f => f.version)).toEqual(['14']);
    const both = { 'group_vars/all.yml': 'pg_version: "11"\n', 'ops/group_vars/all.yml': 'pg_version: "15"\n' };
    expect(run(p, task, both).map(f => [f.version, f.file])).toEqual([['15', 'ops/group_vars/all.yml']]);
  });
  it('role vars/main.yml beats play vars', () => {
    const play = '- hosts: all\n  vars:\n    pg_version: "10"\n  tasks:\n    - amazon.aws.rds_instance:\n        engine: postgres\n        engine_version: "{{ pg_version }}"\n';
    expect(run('roles/db/tasks/main.yml', play, { 'roles/db/vars/main.yml': 'pg_version: "16"\n' }).map(f => f.version)).toEqual(['16']);
  });
  it('meta/runtime.yaml and compound requires_ansible', () => {
    expect(run('meta/runtime.yaml', 'requires_ansible: ">=2.12,<2.16"\n').map(f => [f.product, f.version, f.rawVersion])).toEqual([['ansible-core', '2.12', '>=2.12,<2.16']]);
  });
  it('reads ansible.cfg once per directory per run', () => {
    const reads: string[] = [];
    const ctx = { readFile: (p: string) => { reads.push(p); return undefined; } };
    const d = allDetectors.find(x => x.id === 'ansible')!;
    d.detect({ path: 'ops/a.yml', text: '- hosts: a\n  tasks: []\n' }, ctx);
    d.detect({ path: 'ops/b.yml', text: '- hosts: a\n  tasks: []\n' }, ctx);
    expect(reads.filter(r => r.endsWith('ansible.cfg'))).toEqual(['ansible.cfg', 'ops/ansible.cfg']);
  });
});
