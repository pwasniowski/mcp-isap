"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
// Polyfill "Iterator helpers" (ES2025) dla Node 20.
// pdf.js (w unpdf) zaklada globalny `Iterator` i metody typu .toArray()/.take(),
// ktore sa dopiero w Node 22. Bez tego ekstrakcja tekstu z PDF na Node 20 konczy sie
// "ReferenceError: Iterator is not defined". Na Node 22+ ten plik nic nie robi.
/* eslint-disable @typescript-eslint/no-explicit-any */
const g = globalThis;
if (typeof g.Iterator === "undefined") {
    const IteratorPrototype = Object.getPrototypeOf(Object.getPrototypeOf([][Symbol.iterator]()));
    function Iterator() {
        if (new.target === undefined || new.target === Iterator)
            throw new TypeError("Iterator is abstract");
    }
    Iterator.prototype = IteratorPrototype;
    Object.defineProperty(IteratorPrototype, "constructor", { value: Iterator, writable: true, configurable: true });
    const wrap = (gen) => gen;
    const methods = {
        map(fn) { const it = this; let i = 0; return wrap((function* () { for (const v of { [Symbol.iterator]: () => it })
            yield fn(v, i++); })()); },
        filter(fn) { const it = this; let i = 0; return wrap((function* () { for (const v of { [Symbol.iterator]: () => it })
            if (fn(v, i++))
                yield v; })()); },
        take(n) { const it = this; return wrap((function* () { let left = Number(n); if (left <= 0)
            return; for (const v of { [Symbol.iterator]: () => it }) {
            yield v;
            if (--left <= 0)
                return;
        } })()); },
        drop(n) { const it = this; return wrap((function* () { let left = Number(n); for (const v of { [Symbol.iterator]: () => it }) {
            if (left > 0) {
                left--;
                continue;
            }
            yield v;
        } })()); },
        flatMap(fn) { const it = this; let i = 0; return wrap((function* () { for (const v of { [Symbol.iterator]: () => it })
            yield* fn(v, i++); })()); },
        toArray() { const out = []; for (const v of { [Symbol.iterator]: () => this })
            out.push(v); return out; },
        forEach(fn) { let i = 0; for (const v of { [Symbol.iterator]: () => this })
            fn(v, i++); },
        some(fn) { let i = 0; for (const v of { [Symbol.iterator]: () => this })
            if (fn(v, i++))
                return true; return false; },
        every(fn) { let i = 0; for (const v of { [Symbol.iterator]: () => this })
            if (!fn(v, i++))
                return false; return true; },
        find(fn) { let i = 0; for (const v of { [Symbol.iterator]: () => this })
            if (fn(v, i++))
                return v; return undefined; },
        reduce(fn, ...init) { let i = 0; let acc; let has = init.length > 0; if (has)
            acc = init[0]; for (const v of { [Symbol.iterator]: () => this }) {
            if (!has) {
                acc = v;
                has = true;
                i++;
                continue;
            }
            acc = fn(acc, v, i++);
        } if (!has)
            throw new TypeError("Reduce of empty iterator with no initial value"); return acc; },
    };
    for (const [name, fn] of Object.entries(methods)) {
        if (typeof IteratorPrototype[name] !== "function") {
            Object.defineProperty(IteratorPrototype, name, { value: fn, writable: true, configurable: true });
        }
    }
    Iterator.from = (o) => {
        const it = typeof o?.[Symbol.iterator] === "function" ? o[Symbol.iterator]() : o;
        return Object.getPrototypeOf(it) && it instanceof Iterator ? it : wrap((function* () { yield* { [Symbol.iterator]: () => it }; })());
    };
    g.Iterator = Iterator;
}
//# sourceMappingURL=iterator-polyfill.js.map