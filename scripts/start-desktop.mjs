import electron from 'electron';
import {spawn} from 'node:child_process';
import {resolve} from 'node:path';
const env = {...process.env}; delete env.ELECTRON_RUN_AS_NODE;
const child = spawn(electron, [resolve(import.meta.dirname, '../desktop/main.cjs')], {env, stdio: 'inherit'});
child.on('exit', code => process.exit(code ?? 1));
