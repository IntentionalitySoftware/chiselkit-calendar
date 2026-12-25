"use strict";
// The MCP SDK client's StdioClientTransport spawns the server through cross-spawn, whose Windows command
// lookup pulls in two ISC packages (which, isexe). On POSIX cross-spawn is child_process; this is that.
const { spawn, spawnSync } = require("node:child_process");
module.exports = spawn;
module.exports.spawn = spawn;
module.exports.sync = spawnSync;
