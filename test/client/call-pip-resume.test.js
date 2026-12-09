// Al salir de Picture-in-Picture no basta con cambiar el icono: hay que
// restaurar el escenario y reanudar explícitamente el video remoto.
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const INDEX = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'index.html'), 'utf8');
function section(start, end) {
    const from = INDEX.indexOf(start);
    const to = INDEX.indexOf(end, from + start.length);
    assert.ok(from >= 0 && to > from, `sección localizable: ${start}`);
    return INDEX.slice(from, to);
}

test('salir de PiP reanuda el video y restaura su visibilidad', () => {
    const resume = section('function resumeRemoteCallPlayback(', 'async function recoverCallMedia()');
    assert.match(resume, /setRemoteVideoEnabled\(/);
    assert.match(resume, /layoutCallVideos\(\)/);
    assert.match(resume, /remote\.play\(\)/);
    assert.match(resume, /\.catch\(/);
});

test('enter y leave PiP llaman a la reanudación', () => {
    const bindings = section('function bindCallDeviceSelectors()', 'let proxSensor');
    assert.match(bindings, /addEventListener\('enterpictureinpicture'[\s\S]*resumeRemoteCallPlayback/);
    assert.match(bindings, /addEventListener\('leavepictureinpicture'[\s\S]*resumeRemoteCallPlayback/);
});

test('el botón manual también reanuda después de cerrar PiP', () => {
    const pip = section('async function openCallPip()', '/* Al ir a segundo plano');
    assert.match(pip, /document\.exitPictureInPicture\(\)/);
    assert.match(pip, /resumeRemoteCallPlayback\(remote\)/);
});

test('el regreso automático a primer plano reanuda el video', () => {
    const visibility = section('let autoBgCallPip', 'async function recoverCallMedia()');
    assert.match(visibility, /document\.exitPictureInPicture\(\)/);
    assert.match(visibility, /resumeRemoteCallPlayback\(remote\)/);
});
