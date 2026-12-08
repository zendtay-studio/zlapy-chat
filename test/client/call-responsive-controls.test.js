// Regresión visual: con menos de 388 px los botones de llamada se estrechaban
// pero conservaban 60 px de alto, convirtiendo los círculos en óvalos.
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const INDEX = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'index.html'), 'utf8');
const RESPONSIVE = INDEX.slice(
    INDEX.indexOf('/* Controles de llamada responsivos */'),
    INDEX.indexOf('#callRing {', INDEX.indexOf('/* Controles de llamada responsivos */'))
);
const BUTTON_SELECTOR = /#callLayer \.callBtns button,\s*#callLayer \.callMore button\s*\{([^}]+)\}/g;

function mediaBlock(maxWidth) {
    const marker = `@media (max-width:${maxWidth}px)`;
    const start = RESPONSIVE.indexOf(marker);
    assert.ok(start >= 0, `existe breakpoint ${maxWidth}`);
    const next = RESPONSIVE.indexOf('@media', start + marker.length);
    return RESPONSIVE.slice(start, next < 0 ? RESPONSIVE.length : next);
}

function measurements(block) {
    const rules = [...block.matchAll(BUTTON_SELECTOR)];
    const body = rules.at(-1)?.[1] || '';
    const size = Number(/width:\s*(\d+)px/.exec(body)?.[1]);
    const flexBasis = Number(/flex-basis:\s*(\d+)px/.exec(body)?.[1]);
    const gap = Number(/gap:\s*(\d+)px/.exec(block)?.[1]);
    const inline = Number(/padding-inline:\s*(\d+)px/.exec(block)?.[1]);
    return { size, flexBasis, gap, inline };
}

test('los botones no se encogen ni se deforman como elementos flex', () => {
    assert.match(RESPONSIVE, /flex:\s*0 0 60px/);
    assert.match(RESPONSIVE, /#callStage\s*\{[^}]*min-height:\s*0/);
});

for (const [breakpoint, expectedSize] of [[480, 54], [360, 48], [280, 42]]) {
    test(`breakpoint ${breakpoint}: cinco controles caben y conservan forma cuadrada`, () => {
        const block = mediaBlock(breakpoint);
        const { size, flexBasis, gap, inline } = measurements(block);
        assert.equal(size, expectedSize);
        assert.equal(flexBasis, expectedSize);
        assert.match(block, new RegExp(`height:\\s*${expectedSize}px`));
        const needed = 5 * size + 4 * gap + 2 * inline;
        assert.ok(needed <= breakpoint, `${needed}px necesarios <= ${breakpoint}px disponibles`);
        if (breakpoint === 280) assert.ok(needed <= 240, `${needed}px también cabe en una pantalla de 240px`);
    });
}

test('los controles respetan la barra de navegación del móvil', () => {
    assert.match(RESPONSIVE, /env\(safe-area-inset-bottom\)/);
});
