## NightShift Crucible

A standalone TypeScript CLI order allocator with UTC-minute cutoffs.

### Example
- Stock 3+2, order 5: 1 min before cutoff allocates 5, exact cutoff allocates 0.

### Install
- npm install nightshift-crucible

### Run
- nightshift-crucible --stock 3+2 --order 5

### Stop
- nightshift-crucible stop

### Resume
- nightshift-crucible resume

### Limits
- Maximum stock and order values: 100
- Cutoff time resolution: minute