import { test } from 'bun:test';
import { MUTATION_SHARDS, runMutations } from './mutations-runner';

test('known accident mutations (generate-1) each fail a real generated scenario', async () => {
  await runMutations(MUTATION_SHARDS['generate-1']);
}, 360_000);
