// The agents the tests start, and those their runs start, have this machine's target only: never GitHub's, which
// would ask the real `gh` at each start. A test that wants a target gives it (`startAgent({ targets })`).
process.env.TOWERLINE_TARGETS = "";
