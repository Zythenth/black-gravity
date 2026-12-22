import { workflowCheckpointSha256 } from './workflows.js';
import { lstatSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { BridgeError } from './types.js';
import { StateStore, replaceStateFile } from './state-store.js';
import { coordinationErrorFields, groupRecordSchema, groupDefinitionSha256, type GroupRecord } from './group-contract.js';
import { groupReadiness } from './task-groups.js';

const GROUP_FILE_LIMIT = 5 * 1024 * 1024;
const GROUP_STAT_ATTEMPTS = 4;

type GroupStateCheck = 'lstat' | 'unsafe-file' | 'read' | 'json' | 'schema' | 'identity' | 'checkpoint' | 'profiles' | 'readiness';
type UnsafeFileReason = 'not-file' | 'symlink' | 'nlink' | 'size';

export class GroupStore {
  readonly state: StateStore;
  private readonly root: string;
  private readonly identity: string;
  constructor(directory: string) {
    this.state = new StateStore(directory);
    this.root = realpathSync.native(directory);
    this.identity = this.directoryIdentity();
  }
  private directoryIdentity(): string {
    let current = this.root;
    for (;;) {
      const stat = lstatSync(current);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new BridgeError('INVALID_STATE', 'Unsafe group storage ancestry');
      const parent = path.dirname(current); if (parent === current) break; current = parent;
    }
    const stat = lstatSync(this.root, { bigint: true });
    return stat.dev.toString() + ':' + stat.ino.toString();
  }
  private file(groupId: string): string {
    if (this.directoryIdentity() !== this.identity) throw new BridgeError('INVALID_STATE', 'Group storage identity changed');
    if (!/^[a-f0-9-]{36}$/i.test(groupId)) throw new BridgeError('INVALID_GROUP', 'Invalid group ID');
    return path.join(this.root, 'group-' + groupId.toLowerCase() + '.json');
  }
  read(groupId: string): GroupRecord {
    const file = this.file(groupId);
    let check: GroupStateCheck = 'lstat';
    let reason: UnsafeFileReason | undefined;
    try {
      let stat = lstatSync(file);
      // Atomic replacement can detach a regular inode while lstat is collecting its metadata.
      // Never accept that inode; look up the current name and apply all checks again.
      for (let attempt = 1; stat.isFile() && !stat.isSymbolicLink() && stat.size <= GROUP_FILE_LIMIT && stat.nlink === 0; attempt++) {
        if (attempt === GROUP_STAT_ATTEMPTS) throw new BridgeError('STATE_BUSY', 'Group state is changing; retry the read');
        stat = lstatSync(this.file(groupId));
      }
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > GROUP_FILE_LIMIT) {
        check = 'unsafe-file';
        reason = stat.isSymbolicLink() ? 'symlink' : !stat.isFile() ? 'not-file' : stat.nlink !== 1 ? 'nlink' : 'size';
        throw Error('Unsafe group file');
      }
      check = 'read';
      const content = readFileSync(file, 'utf8');
      check = 'json';
      const parsed: unknown = JSON.parse(content);
      check = 'schema';
      const record = groupRecordSchema.parse(parsed);
      check = 'identity';
      if (record.groupId.toLowerCase() !== groupId.toLowerCase() || record.definitionSha256 !== groupDefinitionSha256(record.definition)) throw Error('Group identity or definition changed');
      check = 'checkpoint';
      for (const node of Object.values(record.nodes)) if (node.checkpoint && node.checkpoint.sha256 !== workflowCheckpointSha256(node.checkpoint.data)) throw Error('Workflow checkpoint identity changed');
      check = 'profiles';
      const keys = record.definition.jobs.map(job => job.key);
      if (Object.keys(record.profiles).length !== keys.length || keys.some(key => !Object.hasOwn(record.profiles, key))) throw Error('Group profiles mismatch');
      check = 'readiness';
      groupReadiness({ nodes: record.definition.jobs.map(({ key, owner, dependsOn }) => ({ key, owner, dependsOn })) },
        Object.fromEntries(Object.entries(record.nodes).map(([key, value]) => [key, value.state])));
      return record;
    } catch (error) {
      if (check === 'lstat' && error instanceof BridgeError && error.code === 'STATE_BUSY') throw error;
      const fields = coordinationErrorFields(error);
      if (fields.code === 'ENOENT') throw new BridgeError('GROUP_NOT_FOUND', 'Unknown group');
      const cause = { ...fields, check, ...(reason ? { reason } : {}) };
      process.stderr.write('Group state rejected: ' + JSON.stringify({ groupId, ...cause }) + '\n');
      throw new BridgeError('INVALID_STATE', 'Invalid private group state', { cause });
    }
  }
  list(): GroupRecord[] {
    this.file(randomUUID());
    return readdirSync(this.root).filter(name => /^group-[a-f0-9-]{36}\.json$/.test(name)).map(name => this.read(name.slice(6, -5)));
  }
  write(record: GroupRecord): void {
    const validated = groupRecordSchema.parse(record), file = this.file(record.groupId), temporary = file + '.' + randomUUID() + '.tmp';
    // Callers hold the corresponding group lock across read, decision and write.
    try {
      try { this.read(record.groupId); } catch (error) { if (!(error instanceof BridgeError) || error.code !== 'GROUP_NOT_FOUND') throw error; }
      writeFileSync(temporary, JSON.stringify(validated), { flag: 'wx', mode: 0o600, flush: true });
      replaceStateFile(temporary, file);
    } finally { rmSync(temporary, { force: true }); }
  }
}
