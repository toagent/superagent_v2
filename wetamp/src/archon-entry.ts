import { installSuperagentSpi } from './spi';

installSuperagentSpi();
// Detached re-invocations preserve argv[1], so resume uses the same execution boundary.
await import('@archon/cli/cli');
