import { A as e, C as t, D as n, E as r, F as i, I as a, L as o, M as s, N as c, O as l, P as u, S as d, T as f, _ as p, a as m, b as h, d as g, f as _, g as ee, h as te, i as ne, j as re, k as ie, l as v, m as y, n as ae, o as oe, p as se, r as ce, s as le, u as ue, v as de, w as b, x as fe, y as pe } from "../share.js";
// src/reader/zxing_reader.js
function me(e, t) {
	(t == null || t > e.length) && (t = e.length);
	for (var n = 0, r = Array(t); n < t; n++) r[n] = e[n];
	return r;
}
function x(e) {
	if (Array.isArray(e)) return e;
}
function he(e, t, n) {
	return t in e ? Object.defineProperty(e, t, {
		value: n,
		enumerable: !0,
		configurable: !0,
		writable: !0
	}) : e[t] = n, e;
}
function S(e) {
	if (typeof Symbol < "u" && e[Symbol.iterator] != null || e["@@iterator"] != null) return Array.from(e);
}
function C(e, t) {
	var n = e == null ? null : typeof Symbol < "u" && e[Symbol.iterator] || e["@@iterator"];
	if (n != null) {
		var r = [], i = !0, a = !1, o, s;
		try {
			for (n = n.call(e); !(i = (o = n.next()).done) && (r.push(o.value), !(t && r.length === t)); i = !0);
		} catch (e) {
			a = !0, s = e;
		} finally {
			try {
				!i && n.return != null && n.return();
			} finally {
				if (a) throw s;
			}
		}
		return r;
	}
}
function w() {
	throw TypeError("Invalid attempt to destructure non-iterable instance.\nIn order to be iterable, non-array objects must have a [Symbol.iterator]() method.");
}
function ge(e, t) {
	return x(e) || C(e, t) || T(e, t) || w();
}
function _e(e) {
	return x(e) || S(e) || T(e) || w();
}
function T(e, t) {
	if (e) {
		if (typeof e == "string") return me(e, t);
		var n = Object.prototype.toString.call(e).slice(8, -1);
		if (n === "Object" && e.constructor && (n = e.constructor.name), n === "Map" || n === "Set") return Array.from(e);
		if (n === "Arguments" || /^(?:Ui|I)nt(?:8|16|32)(?:Clamped)?Array$/.test(n)) return me(e, t);
	}
}
async function E() {
	let e = arguments.length > 0 && arguments[0] !== void 0 ? arguments[0] : {};
	var t, n, r = e, i = !!globalThis.window, a = !!globalThis.WorkerGlobalScope;
	(n = globalThis.process) != null && (t = n.versions) != null && t.node && globalThis.process;
	var o = (e, t) => {
		throw t;
	}, s = void 0, c = "";
	function l(e) {
		return r.locateFile ? r.locateFile(e, c) : c + e;
	}
	var u, d;
	if (i || a || typeof fetch == "function") {
		try {
			c = new URL(".", s).href;
		} catch {}
		a && (d = (e) => {
			var t = new XMLHttpRequest();
			return t.open("GET", e, !1), t.responseType = "arraybuffer", t.send(null), new Uint8Array(t.response);
		}), u = async (e) => {
			var t = await fetch(e, { credentials: "same-origin" });
			if (t.ok) return t.arrayBuffer();
			throw Error(t.status + " : " + t.url);
		};
	}
	console.log.bind(console);
	var f = console.error.bind(console), p, m = !1, h;
	class g {}
	class _ extends g {
		constructor(e) {
			super(), this.excPtr = e;
		}
	}
	function ee() {
		return yn.buffer;
	}
	function te() {
		var e;
		if (!(b != null && (e = b.buffer) != null && e.resizable)) {
			var t = ee();
			b = new Int8Array(t), yt = new Int16Array(t), r.HEAPU8 = H = new Uint8Array(t), X = new Uint16Array(t), bt = new Int32Array(t), E = new Uint32Array(t), gt = new Float32Array(t), _t = new Float64Array(t);
		}
	}
	function ne() {
		var e = r.preRun;
		e && (typeof e == "function" && (e = [e]), me.push(...e)), fe(me);
	}
	function re() {
		Cn.sa();
	}
	function ie() {
		var e = r.postRun;
		e && (typeof e == "function" && (e = [e]), pe.push(...e)), fe(pe);
	}
	function v(e) {
		var t;
		throw (t = r.onAbort) == null || t.call(r, e), e = `Aborted(${e})`, f(e), m = !0, e += ". Build with -sASSERTIONS for more info.", new WebAssembly.RuntimeError(e);
	}
	var y;
	function ae() {
		return l("zxing_reader.wasm");
	}
	function oe(e) {
		if (e == y && p) return new Uint8Array(p);
		if (d) return d(e);
		throw "both async and sync fetching of the wasm failed";
	}
	async function se(e) {
		if (!p) try {
			return await u(e);
		} catch {}
		return oe(e);
	}
	async function ce(e, t) {
		try {
			var n = await se(e);
			return await WebAssembly.instantiate(n, t);
		} catch (e) {
			f(`failed to asynchronously prepare wasm: ${e}`), v(e);
		}
	}
	async function le(e, t, n) {
		if (!e) try {
			var r = fetch(t, { credentials: "same-origin" });
			return await WebAssembly.instantiateStreaming(r, n);
		} catch (e) {
			f(`wasm streaming compile failed: ${e}`), f("falling back to ArrayBuffer instantiation");
		}
		return ce(t, n);
	}
	function ue() {
		return { a: Sn };
	}
	class de {
		constructor(e) {
			he(this, "name", "ExitStatus"), this.message = `Program terminated with exit(${e})`, this.status = e;
		}
	}
	var b, fe = (e) => {
		for (; e.length > 0;) e.shift()(r);
	}, pe = [], me = [], x = !0, S = (e) => fn(e), C = () => mn(), w = [], T = (e) => {
		var t = w[e];
		return t || (w[e] = t = bn.get(e)), t;
	}, E;
	class D {
		set_type(e) {
			E[this.ptr + 4 >> 2] = e;
		}
		get_type() {
			return E[this.ptr + 4 >> 2];
		}
		set_destructor(e) {
			E[this.ptr + 8 >> 2] = e;
		}
		get_destructor() {
			return E[this.ptr + 8 >> 2];
		}
		set_caught(e) {
			e = +!!e, b[this.ptr + 12] = e;
		}
		get_caught() {
			return b[this.ptr + 12] != 0;
		}
		set_rethrown(e) {
			e = +!!e, b[this.ptr + 13] = e;
		}
		get_rethrown() {
			return b[this.ptr + 13] != 0;
		}
		init(e, t) {
			this.set_adjusted_ptr(0), this.set_type(e), this.set_destructor(t);
		}
		set_adjusted_ptr(e) {
			E[this.ptr + 16 >> 2] = e;
		}
		get_adjusted_ptr() {
			return E[this.ptr + 16 >> 2];
		}
		constructor(e) {
			this.excPtr = e, this.ptr = e - 24;
		}
	}
	var O = [], k = 0, A = null, j = (e) => dn(e), ve = (e) => {
		var t = A == null ? void 0 : A.excPtr;
		if (!t) return j(0), 0;
		var n = new D(t);
		n.set_adjusted_ptr(t);
		var r = n.get_type();
		if (!r) return j(0), t;
		for (var i of e) {
			if (!i || i === r) break;
			var a = n.ptr + 16;
			if (_n(i, r, a)) return j(i), t;
		}
		return j(r), t;
	}, ye = (e) => {
		throw e;
	}, be = (e) => {
		throw e;
	};
	function M(e) {
		return this.fromWireType(E[e >> 2]);
	}
	var xe = (e) => {
		for (; e.length;) {
			var t = e.pop();
			e.pop()(t);
		}
	}, Se = (e) => pn(e), N = {}, P = {}, F = {};
	class I extends Error {
		constructor(e) {
			super(e), this.name = "BindingError";
		}
	}
	var L = (e) => {
		throw new I(e);
	}, R = {};
	function Ce(e, t) {
		let n = arguments.length > 2 && arguments[2] !== void 0 ? arguments[2] : {};
		var r = t.name;
		if (e || L(`type "${r}" must have a positive integer typeid pointer`), F[e]) {
			if (n.ignoreDuplicateRegistrations) return;
			L(`Cannot register type '${r}' twice`);
		}
		if (F[e] = t, delete R[e], P[e]) {
			var i = P[e];
			delete P[e], i.forEach((e) => e());
		}
	}
	function z(e, t) {
		return Ce(e, t, arguments.length > 2 && arguments[2] !== void 0 ? arguments[2] : {});
	}
	class we extends Error {
		constructor(e) {
			super(e), this.name = "InternalError";
		}
	}
	var B = (e) => {
		throw new we(e);
	}, V = (e, t, n) => {
		e.forEach((e) => R[e] = t);
		function r(t) {
			var r = n(t);
			r.length !== e.length && B("Mismatched type converter count");
			for (var i = 0; i < e.length; ++i) z(e[i], r[i]);
		}
		var i = Array(t.length), a = [], o = 0;
		for (let e of t.entries()) {
			let t = ge(e, 2), n = t[0], u = t[1];
			if (F[u]) i[n] = F[u];
			else {
				var s, c, l;
				a.push(u), ((l = (s = P)[c = u]) == null ? s[c] = [] : l).push(() => {
					i[n] = F[u], ++o, o === a.length && r(i);
				});
			}
		}
		a.length === 0 && r(i);
	}, H, Te = (e, t) => H.fill(0, e, e + t), Ee = {}, U = (e) => {
		var t = e, n = e >= 1024 && e < 195912;
		if (n) {
			var r = Ee[t];
			if (r != null) return r;
		}
		for (var i = "";;) {
			var a = H[e++];
			if (!a) break;
			i += String.fromCharCode(a);
		}
		return n && (Ee[t] = i), i;
	}, De = !1, Oe = () => {}, ke = (e) => {
		e.smartPtr ? e.smartPtrType.rawDestructor(e.smartPtr) : e.ptrType.registeredClass.rawDestructor(e.ptr);
	}, Ae = (e) => {
		--e.count.value, e.count.value === 0 && ke(e);
	}, W = (e) => globalThis.FinalizationRegistry ? (De = new FinalizationRegistry((e) => {
		Ae(e.$$);
	}), W = (e) => {
		var t = e.$$;
		if (t.smartPtr) {
			var n = { $$: t };
			De.register(e, n, e);
		}
		return e;
	}, Oe = (e) => De.unregister(e), W(e)) : (W = (e) => e, e), je = [], Me = (e) => ({
		count: e.count,
		deleteScheduled: e.deleteScheduled,
		preservePointerOnDelete: e.preservePointerOnDelete,
		ptr: e.ptr,
		ptrType: e.ptrType,
		smartPtr: e.smartPtr,
		smartPtrType: e.smartPtrType
	}), Ne = (e) => {
		L(function(e) {
			return e.$$.ptrType.registeredClass.name;
		}(e) + " instance already deleted");
	};
	function G() {}
	function Pe(e, t, n, r, i, a, o, s) {
		this.name = e, this.constructor = t, this.instancePrototype = n, this.rawDestructor = r, this.baseClass = i, this.getActualType = a, this.upcast = o, this.downcast = s, this.pureVirtualFunctions = [];
	}
	var Fe = (e) => {
		if (e === null) return "null";
		var t = typeof e;
		return t === "object" || t === "array" || t === "function" ? e.toString() : "" + e;
	}, Ie = (e, t, n) => {
		for (; t !== n;) t.upcast || L(`Expected null or instance of ${n.name}, got an instance of ${t.name}`), e = t.upcast(e), t = t.baseClass;
		return e;
	};
	function Le(e, t) {
		if (t === null) return this.isReference && L(`null is not a valid ${this.name}`), 0;
		t.$$ || L(`Cannot pass "${Fe(t)}" as a ${this.name}`), t.$$.ptr || L(`Cannot pass deleted object as a pointer of type ${this.name}`);
		var n = t.$$.ptrType.registeredClass;
		return Ie(t.$$.ptr, n, this.registeredClass);
	}
	var Re = [], K = [
		0,
		1,
		,
		1,
		null,
		1,
		!0,
		1,
		!1,
		1
	], q = {
		toValue: (e) => (e || L(`Cannot use deleted val. handle = ${e}`), K[e]),
		toHandle: (e) => {
			switch (e) {
				case void 0: return 2;
				case null: return 4;
				case !0: return 6;
				case !1: return 8;
				default: {
					let t = Re.pop() || K.length;
					return K[t] = e, K[t + 1] = 1, t;
				}
			}
		}
	};
	function ze(e, t) {
		var n;
		if (t === null) return this.isReference && L(`null is not a valid ${this.name}`), this.isSmartPointer ? (n = this.rawConstructor(), e !== null && e.push(this.rawDestructor, n), n) : 0;
		t && t.$$ || L(`Cannot pass "${Fe(t)}" as a ${this.name}`), t.$$.ptr || L(`Cannot pass deleted object as a pointer of type ${this.name}`), !this.isConst && t.$$.ptrType.isConst && L(`Cannot convert argument of type ${t.$$.smartPtrType ? t.$$.smartPtrType.name : t.$$.ptrType.name} to parameter type ${this.name}`);
		var r = t.$$.ptrType.registeredClass;
		if (n = Ie(t.$$.ptr, r, this.registeredClass), this.isSmartPointer) switch (t.$$.smartPtr === void 0 && L("Passing raw pointer to smart pointer is illegal"), this.sharingPolicy) {
			case 0:
				t.$$.smartPtrType === this ? n = t.$$.smartPtr : L(`Cannot convert argument of type ${t.$$.smartPtrType ? t.$$.smartPtrType.name : t.$$.ptrType.name} to parameter type ${this.name}`);
				break;
			case 1:
				n = t.$$.smartPtr;
				break;
			case 2:
				if (t.$$.smartPtrType === this) n = t.$$.smartPtr;
				else {
					var i = t.clone();
					n = this.rawShare(n, q.toHandle(() => i.delete())), e !== null && e.push(this.rawDestructor, n);
				}
				break;
			default: L("Unsupported sharing policy");
		}
		return n;
	}
	var Be = (e, t, n) => {
		if (t === n) return e;
		if (n.baseClass === void 0) return null;
		var r = Be(e, t, n.baseClass);
		return r === null ? null : n.downcast(r);
	}, Ve = (e, t) => {
		for (t === void 0 && L("ptr should not be undefined"); e.baseClass;) t = e.upcast(t), e = e.baseClass;
		return t;
	}, He = /* @__PURE__ */ new Map(), Ue = (e, t) => (t = Ve(e, t), He.get(t)), J = (e, t) => (t.ptrType && t.ptr || B("makeClassHandle requires ptr and ptrType"), !!t.smartPtrType != !!t.smartPtr && B("Both smartPtrType and smartPtr must be specified"), t.count = { value: 1 }, W(Object.create(e, { $$: {
		value: t,
		writable: !0
	} }))), We = {};
	function Ge(e) {
		var t = this.getPointee(e);
		if (!t) return this.destructor(e), null;
		var n = Ue(this.registeredClass, t);
		if (n !== void 0) {
			if (n.$$.count.value === 0) return n.$$.ptr = t, n.$$.smartPtr = e, n.clone();
			var r = n.clone();
			return this.destructor(e), r;
		}
		function i() {
			return this.isSmartPointer ? J(this.registeredClass.instancePrototype, {
				ptrType: this.pointeeType,
				ptr: t,
				smartPtrType: this,
				smartPtr: e
			}) : J(this.registeredClass.instancePrototype, {
				ptrType: this,
				ptr: e
			});
		}
		var a = We[this.registeredClass.getActualType(t)];
		if (!a) return i.call(this);
		var o = this.isConst ? a.constPointerType : a.pointerType, s = Be(t, this.registeredClass, o.registeredClass);
		return s === null ? i.call(this) : this.isSmartPointer ? J(o.registeredClass.instancePrototype, {
			ptrType: o,
			ptr: s,
			smartPtrType: this,
			smartPtr: e
		}) : J(o.registeredClass.instancePrototype, {
			ptrType: o,
			ptr: s
		});
	}
	function Ke(e, t) {
		if (t === null) return this.isReference && L(`null is not a valid ${this.name}`), 0;
		t.$$ || L(`Cannot pass "${Fe(t)}" as a ${this.name}`), t.$$.ptr || L(`Cannot pass deleted object as a pointer of type ${this.name}`), t.$$.ptrType.isConst && L(`Cannot convert argument of type ${t.$$.ptrType.name} to parameter type ${this.name}`);
		var n = t.$$.ptrType.registeredClass;
		return Ie(t.$$.ptr, n, this.registeredClass);
	}
	function qe(e, t, n, r, i, a, o, s, c, l, u) {
		this.name = e, this.registeredClass = t, this.isReference = n, this.isConst = r, this.isSmartPointer = i, this.pointeeType = a, this.sharingPolicy = o, this.rawGetPointee = s, this.rawConstructor = c, this.rawShare = l, this.rawDestructor = u, !i && t.baseClass === void 0 ? this.toWireType = r ? Le : Ke : (this.toWireType = ze, i && (this.usesDestructor = !0));
	}
	var Je = (e, t) => Object.defineProperty(t, "name", { value: e }), Ye = {}, Xe = (e, t, n) => (e = e.replace(/p/g, "i"), (0, Ye[e])(t, ...n)), Ze = function(e, t) {
		let n = arguments.length > 2 && arguments[2] !== void 0 ? arguments[2] : [];
		return e.includes("j") ? Xe(e, t, n) : function(e) {
			return e;
		}(T(t)(...n));
	}, Qe = (e, t) => function() {
		return Ze(e, t, [...arguments]);
	}, Y = (e, t) => {
		e = U(e);
		var n = function() {
			return e.includes("j") ? Qe(e, t) : T(t);
		}();
		return typeof n != "function" && L(`unknown function pointer with signature ${e}: ${t}`), n;
	}, $e = (e, t, n) => {
		if (e[t].overloadTable === void 0) {
			var r = e[t];
			e[t] = function() {
				var r = [...arguments];
				return e[t].overloadTable[r.length] || L(`Function '${n}' called with an invalid number of arguments (${r.length}) - expects one of (${e[t].overloadTable})!`), e[t].overloadTable[r.length].apply(this, r);
			}, e[t].overloadTable = [], e[t].overloadTable[r.argCount] = r;
		}
	}, et = (e, t) => Object.prototype.hasOwnProperty.call(e, t), tt = (e, t, n) => {
		et(r, e) ? ((n === void 0 || r[e].overloadTable !== void 0 && r[e].overloadTable[n] !== void 0) && L(`Cannot register public name '${e}' twice`), $e(r, e, e), r[e].overloadTable[n] && L(`Cannot register multiple overloads of a function with the same number of arguments (${n})!`), r[e].overloadTable[n] = t) : (r[e] = t, r[e].argCount = n);
	}, nt = (e) => {
		e = e.replace(/[^a-zA-Z0-9_]/g, "$");
		var t = e.charCodeAt(0);
		return t >= 48 && t <= 57 ? `_${e}` : e;
	}, rt = (e, t, n) => {
		et(r, e) || B("Replacing nonexistent public symbol"), r[e].overloadTable !== void 0 && n !== void 0 ? r[e].overloadTable[n] = t : (r[e] = t, r[e].argCount = n);
	};
	class it extends Error {}
	var at = (e) => {
		var t = on(e), n = U(t);
		return cn(t), n;
	}, ot = (e, t) => {
		var n = [], r = {};
		throw t.forEach(function e(t) {
			r[t] || F[t] || (R[t] ? R[t].forEach(e) : (n.push(t), r[t] = !0));
		}), new it(`${e}: ` + n.map(at).join([", "]));
	};
	function st(e) {
		for (var t = 1; t < e.length; ++t) if (e[t] !== null && e[t].argStackAlloc) return !0;
		return !1;
	}
	var ct = {
		ftfd3: function(e, t, n, r, i, a, o, s, c, l) {
			return function(e, t, o) {
				var u = [], d = n(r, s(u, e), c(u, t), l(u, o));
				return i(u), a(d);
			};
		},
		ftfd4: function(e, t, n, r, i, a, o, s, c, l, u) {
			return function(e, t, o, d) {
				var f = [], p = n(r, s(f, e), c(f, t), l(f, o), u(f, d));
				return i(f), a(p);
			};
		},
		ftfn0: function(e, t, n, r, i, a) {
			return function() {
				return a(n(r));
			};
		},
		ftfn3: function(e, t, n, r, i, a, o, s, c, l) {
			return function(e, t, i) {
				return a(n(r, s(null, e), c(null, t), l(null, i)));
			};
		},
		ftfn4: function(e, t, n, r, i, a, o, s, c, l, u) {
			return function(e, t, i, o) {
				return a(n(r, s(null, e), c(null, t), l(null, i), u(null, o)));
			};
		},
		ftfs3: function(e, t, n, r, i, a, o, s, c, l, u, d) {
			return function(e, t, i) {
				var o = s(), f = n(r, l(null, e), u(null, t), d(null, i));
				return c(o), a(f);
			};
		},
		ftfs4: function(e, t, n, r, i, a, o, s, c, l, u, d, f) {
			return function(e, t, i, o) {
				var p = s(), m = n(r, l(null, e), u(null, t), d(null, i), f(null, o));
				return c(p), a(m);
			};
		},
		tffd1: function(e, t, n, r, i, a, o, s) {
			return function(e) {
				var t = [];
				n(r, o(t, this), s(t, e)), i(t);
			};
		},
		tffd2: function(e, t, n, r, i, a, o, s, c) {
			return function(e, t) {
				var a = [];
				n(r, o(a, this), s(a, e), c(a, t)), i(a);
			};
		},
		tffn1: function(e, t, n, r, i, a, o, s) {
			return function(e) {
				n(r, o(null, this), s(null, e));
			};
		},
		tffn2: function(e, t, n, r, i, a, o, s, c) {
			return function(e, t) {
				n(r, o(null, this), s(null, e), c(null, t));
			};
		},
		tffs1: function(e, t, n, r, i, a, o, s, c, l) {
			return function(e) {
				var t = s();
				n(r, o(null, this), l(null, e)), c(t);
			};
		},
		tffs2: function(e, t, n, r, i, a, o, s, c, l, u) {
			return function(e, t) {
				var i = s();
				n(r, o(null, this), l(null, e), u(null, t)), c(i);
			};
		},
		ttfd1: function(e, t, n, r, i, a, o, s) {
			return function(e) {
				var t = [], c = n(r, o(t, this), s(t, e));
				return i(t), a(c);
			};
		},
		ttfd2: function(e, t, n, r, i, a, o, s, c) {
			return function(e, t) {
				var l = [], u = n(r, o(l, this), s(l, e), c(l, t));
				return i(l), a(u);
			};
		},
		ttfn0: function(e, t, n, r, i, a, o) {
			return function() {
				return a(n(r, o(null, this)));
			};
		},
		ttfn1: function(e, t, n, r, i, a, o, s) {
			return function(e) {
				return a(n(r, o(null, this), s(null, e)));
			};
		},
		ttfn2: function(e, t, n, r, i, a, o, s, c) {
			return function(e, t) {
				return a(n(r, o(null, this), s(null, e), c(null, t)));
			};
		},
		ttfs1: function(e, t, n, r, i, a, o, s, c, l) {
			return function(e) {
				var t = s(), i = n(r, o(null, this), l(null, e));
				return c(t), a(i);
			};
		},
		ttfs2: function(e, t, n, r, i, a, o, s, c, l, u) {
			return function(e, t) {
				var i = s(), d = n(r, o(null, this), l(null, e), u(null, t));
				return c(i), a(d);
			};
		}
	};
	function lt(e) {
		for (var t, n = 1; n < e.length; ++n) if ((t = e[n]) != null && t.usesDestructor) return !0;
		return !1;
	}
	function ut(e, t, n, r, i, a) {
		var o = t.length;
		o < 2 && L("argTypes array size mismatch! Must at least get return value and receiver (this) types!");
		var s = t[1] !== null && n !== null, c = lt(t), l = st(t), u = l && !a && !c;
		l && !u && (c = !0);
		var d = !t[0].isVoid, f = o - 2, p = t[0], m = t[1], h = [
			e,
			L,
			r,
			i,
			xe,
			p.fromWireType.bind(p),
			m == null ? void 0 : m.toWireType.bind(m)
		];
		u && h.push(C, S);
		for (var g = 2; g < o; ++g) {
			var _ = t[g];
			h.push(_.toWireType.bind(_));
		}
		return Je(e, (0, ct[`${s ? "t" : "f"}${d ? "t" : "f"}${a ? "t" : "f"}${u ? "s" : c ? "d" : "n"}${f}`])(...h));
	}
	var dt = (e, t) => {
		for (var n = [], r = 0; r < e; r++) n.push(E[t + r * 4 >> 2]);
		return n;
	}, ft = (e) => {
		e = e.trim();
		let t = e.indexOf("(");
		return t === -1 ? e : e.slice(0, t);
	}, pt = [], mt = (e) => {
		if (e > 9 && --K[e + 1] === 0) {
			var t = K[e];
			K[e] = void 0;
			var n = pt[e];
			n && (pt[e] = void 0, n(t)), Re.push(e);
		}
	}, ht = {
		name: "emscripten::val",
		fromWireType: (e) => {
			var t = q.toValue(e);
			return mt(e), t;
		},
		toWireType: (e, t) => q.toHandle(t),
		readValueFromPointer: M
	}, gt, _t, vt = (e, t) => {
		switch (t) {
			case 4: return function(e) {
				return this.fromWireType(gt[e >> 2]);
			};
			case 8: return function(e) {
				return this.fromWireType(_t[e >> 3]);
			};
			default: throw TypeError(`invalid float width (${t}): ${e}`);
		}
	}, yt, bt, X, xt = (e, t, n) => {
		switch (t) {
			case 1: return n ? (e) => b[e] : (e) => H[e];
			case 2: return n ? (e) => yt[e >> 1] : (e) => X[e >> 1];
			case 4: return n ? (e) => bt[e >> 2] : (e) => E[e >> 2];
			default: throw TypeError(`invalid integer width (${t}): ${e}`);
		}
	}, St = (e, t, n) => {
		let r = (e, t) => {
			let n = 0;
			return {
				next() {
					if (n >= e) return { done: !0 };
					let r = n;
					return n++, {
						value: t(r),
						done: !1
					};
				},
				[Symbol.iterator]() {
					return this;
				}
			};
		};
		e[Symbol.iterator] || (e[Symbol.iterator] = function() {
			let e = this[t]();
			return r(e, (e) => this[n](e));
		});
	}, Ct = Object.assign({ optional: !0 }, ht), wt = globalThis.TextDecoder && new TextDecoder(), Tt = (e, t, n, r) => {
		var i = t + n;
		if (r) return i;
		for (; e[t] && !(t >= i);) ++t;
		return t;
	}, Et = function(e) {
		let t = arguments.length > 1 && arguments[1] !== void 0 ? arguments[1] : 0, n = arguments.length > 2 ? arguments[2] : void 0, r = arguments.length > 3 ? arguments[3] : void 0;
		var i = Tt(e, t, n, r);
		if (i - t > 16 && e.buffer && wt) return wt.decode(e.subarray(t, i));
		for (var a = ""; t < i;) {
			var o = e[t++];
			if (!(o & 128)) a += String.fromCharCode(o);
			else {
				var s = e[t++] & 63;
				if ((o & 224) == 192) a += String.fromCharCode((o & 31) << 6 | s);
				else {
					var c = e[t++] & 63;
					if (o = (o & 240) == 224 ? (o & 15) << 12 | s << 6 | c : (o & 7) << 18 | s << 12 | c << 6 | e[t++] & 63, o < 65536) a += String.fromCharCode(o);
					else {
						var l = o - 65536;
						a += String.fromCharCode(55296 | l >> 10, 56320 | l & 1023);
					}
				}
			}
		}
		return a;
	}, Dt = {}, Ot = (e, t, n) => {
		var r = t == null && e >= 1024 && e < 195912;
		if (r) {
			var i = Dt[e];
			if (i != null) return i;
		}
		return i = e ? Et(H, e, t, n) : "", r && (Dt[e] = i), i;
	}, kt = (e) => {
		for (var t = 0, n = 0; n < e.length; ++n) {
			var r = e.codePointAt(n);
			r <= 127 ? t++ : r <= 2047 ? t += 2 : r <= 65535 ? t += 3 : (t += 4, n++);
		}
		return t;
	}, At = (e, t, n, r) => {
		if (!(r > 0)) return 0;
		for (var i = n, a = n + r - 1, o = 0; o < e.length; ++o) {
			var s = e.codePointAt(o);
			if (s <= 127) {
				if (n >= a) break;
				t[n++] = s;
			} else if (s <= 2047) {
				if (n + 1 >= a) break;
				t[n++] = 192 | s >> 6, t[n++] = 128 | s & 63;
			} else if (s <= 65535) {
				if (n + 2 >= a) break;
				t[n++] = 224 | s >> 12, t[n++] = 128 | s >> 6 & 63, t[n++] = 128 | s & 63;
			} else {
				if (n + 3 >= a) break;
				t[n++] = 240 | s >> 18, t[n++] = 128 | s >> 12 & 63, t[n++] = 128 | s >> 6 & 63, t[n++] = 128 | s & 63, o++;
			}
		}
		return t[n] = 0, n - i;
	}, jt = (e, t, n) => At(e, H, t, n), Mt = globalThis.TextDecoder ? new TextDecoder("utf-16le") : void 0, Nt = (e, t, n) => {
		var r = e >> 1, i = Tt(X, r, Math.floor(t / 2), n);
		if (i - r > 16 && Mt) return Mt.decode(X.subarray(r, i));
		for (var a = "", o = r; o < i; ++o) {
			var s = X[o];
			a += String.fromCharCode(s);
		}
		return a;
	}, Pt = (e, t, n) => {
		for (var r = "", i = e >> 2, a = 0; !(a * 4 + 4 > t); a++) {
			var o = E[i + a];
			if (!o && !n) break;
			r += String.fromCodePoint(o);
		}
		return r;
	}, Ft = (e) => e.length * 2, It = (e) => {
		for (var t = 0, n = 0; n < e.length; ++n) e.codePointAt(n) > 65535 && n++, t += 4;
		return t;
	}, Lt = function(e, t) {
		let n = arguments.length > 2 && arguments[2] !== void 0 ? arguments[2] : 0x7fffffff;
		if (n < 2) return 0;
		n -= 2;
		for (var r = t, i = n < e.length * 2 ? Math.floor(n / 2) : e.length, a = 0; a < i; ++a) {
			var o = e.charCodeAt(a);
			yt[t >> 1] = o, t += 2;
		}
		return yt[t >> 1] = 0, t - r;
	}, Rt = function(e, t) {
		let n = arguments.length > 2 && arguments[2] !== void 0 ? arguments[2] : 0x7fffffff;
		if (n < 4) return 0;
		for (var r = t, i = r + n - 4, a = 0; a < e.length; ++a) {
			var o = e.codePointAt(a);
			if (o > 65535 && a++, bt[t >> 2] = o, t += 4, t + 4 > i) break;
		}
		return bt[t >> 2] = 0, t - r;
	}, zt = 0, Bt = [], Vt = (e) => {
		var t = Bt.length;
		return Bt.push(e), t;
	}, Ht = (e, t, n) => {
		var r = [], i = e(r, n);
		return r.length && (E[t >> 2] = q.toHandle(r)), i;
	}, Ut = {
		"2t1": (e, t) => (n, r, i, a) => Ht(e, i, new (q.toValue(n))(t(a))),
		"3t1": (e, t) => (n, r, i, a) => Ht(e, i, t(a))
	}, Wt = (e, t) => {
		var n = F[e];
		return n === void 0 && L(`${t} has unknown type ${at(e)}`), n;
	}, Gt = (e, t) => {
		for (var n = Array(e), r = 0; r < e; ++r) n[r] = Wt(E[t + r * 4 >> 2], `parameter ${r}`);
		return n;
	}, Kt = (e) => q.toValue(E[e >> 2]), qt = {}, Jt = (e) => {
		var t = qt[e];
		return t === void 0 ? U(e) : t;
	}, Yt = (e) => {
		if (e instanceof de || e == "unwind") return h;
		o(0, e);
	}, Xt = () => x || zt > 0, Zt = (e) => {
		if (h = e, !Xt()) {
			var t;
			(t = r.onExit) == null || t.call(r, e), m = !0;
		}
		o(0, new de(e));
	}, Qt = () => {
		if (!Xt()) try {
			an(h);
		} catch (e) {
			Yt(e);
		}
	}, $t = function(e) {
		var t = [...arguments].slice(1);
		if (!m) try {
			return e(...t);
		} catch (e) {
			Yt(e);
		} finally {
			Qt();
		}
	}, Z = /* @__PURE__ */ new Map(), en = () => performance.now(), tn = (e, t) => Math.ceil(e / t) * t, nn = () => 0x80000000, rn = (e) => {
		var t = (e - yn.buffer.byteLength + 65535) / 65536 | 0;
		try {
			return yn.grow(t), te(), 1;
		} catch {}
	}, an = (e) => {
		h = e, Zt(e);
	};
	(() => {
		let e = G.prototype;
		Object.assign(e, {
			isAliasOf(e) {
				if (!(this instanceof G) || !(e instanceof G)) return !1;
				var t = this.$$.ptrType.registeredClass, n = this.$$.ptr;
				e.$$ = e.$$;
				for (var r = e.$$.ptrType.registeredClass, i = e.$$.ptr; t.baseClass;) n = t.upcast(n), t = t.baseClass;
				for (; r.baseClass;) i = r.upcast(i), r = r.baseClass;
				return t === r && n === i;
			},
			clone() {
				if (this.$$.ptr || Ne(this), this.$$.preservePointerOnDelete) return this.$$.count.value += 1, this;
				var e = W(Object.create(Object.getPrototypeOf(this), { $$: { value: Me(this.$$) } }));
				return e.$$.count.value += 1, e.$$.deleteScheduled = !1, e;
			},
			delete() {
				this.$$.ptr || Ne(this), this.$$.deleteScheduled && !this.$$.preservePointerOnDelete && L("Object already scheduled for deletion"), Oe(this), Ae(this.$$), this.$$.preservePointerOnDelete || (this.$$.smartPtr = void 0, this.$$.ptr = void 0);
			},
			isDeleted() {
				return !this.$$.ptr;
			},
			deleteLater() {
				return this.$$.ptr || Ne(this), this.$$.deleteScheduled && !this.$$.preservePointerOnDelete && L("Object already scheduled for deletion"), je.push(this), je.length, this.$$.deleteScheduled = !0, this;
			}
		});
		let t = Symbol.dispose;
		t && (e[t] = e.delete);
	})(), Object.assign(qe.prototype, {
		getPointee(e) {
			return this.rawGetPointee && (e = this.rawGetPointee(e)), e;
		},
		destructor(e) {
			var t, n;
			(t = (n = this).rawDestructor) == null || t.call(n, e);
		},
		readValueFromPointer: M,
		fromWireType: Ge
	}), r.noExitRuntime && (x = r.noExitRuntime), r.print && r.print, r.printErr && (f = r.printErr), r.wasmBinary && (p = r.wasmBinary), r.arguments && r.arguments, r.thisProgram && r.thisProgram;
	var Q = r.preInit;
	if (Q) for (typeof Q == "function" && (r.preInit = Q = [Q]); Q.length > 0;) Q.shift()();
	var on, sn, cn, ln, un, $, dn, fn, pn, mn, hn, gn, _n, vn, yn, bn;
	function xn(e) {
		on = e.ta, sn = r._malloc = e.ua, cn = r._free = e.va, ln = e.wa, un = e.ya, $ = e.za, dn = e.Aa, fn = e.Ba, pn = e.Ca, mn = e.Da, hn = e.Ea, gn = e.Fa, _n = e.Ga, vn = Ye.iiij = e.Ha, yn = e.ra, bn = e.xa;
	}
	var Sn = {
		ba: (e, t) => T(e)(t),
		t: (e) => {
			var t = new D(e);
			return t.get_caught() || (t.set_caught(!0), k--), t.set_rethrown(!1), O.push(t), ln(e);
		},
		K: () => {
			$(0, 0);
			var e = O.pop();
			gn(e.excPtr), A = null;
		},
		a: () => ve([]),
		i: (e) => ve([e]),
		m: (e, t) => ve([e, t]),
		ga: () => {
			O.length || v("no exception to throw");
			var e = O[O.length - 1], t = e.excPtr;
			e.set_rethrown(!0), e.set_caught(!1), k++, hn(t), t = A = new _(t), ye(t);
		},
		s: (e, t, n) => {
			new D(e).init(t, n), hn(e), e = A = new _(e), k++, ye(e);
		},
		e: (e) => {
			e = A == null ? A = new _(e) : A, be(e);
		},
		fa: () => v(""),
		U: (e) => {
			var t = N[e];
			delete N[e];
			let n = t.rawConstructor, r = t.rawDestructor, i = t.valueSize, a = t.isTrivial, o = t.fields;
			var s = o.map((e) => e.getterReturnTypeID).concat(o.map((e) => e.setterArgumentTypeID));
			V([e], s, (e) => {
				var s = {};
				for (var c of o.entries()) {
					let t = ge(c, 2), n = t[0], r = t[1], i = e[n], a = e[n + o.length], u = r.getter, d = r.getterContext, f = r.setter, p = r.setterContext;
					var l = !a.usesDestructor && !a.argStackAlloc ? (e, t) => f(p, e, a.toWireType(null, t)) : (e, t) => {
						var n = [];
						f(p, e, a.toWireType(n, t)), xe(n);
					};
					s[r.fieldName] = {
						read: (e) => i.fromWireType(u(d, e)),
						write: l,
						optional: i.optional
					};
				}
				return [{
					name: t.name,
					fromWireType: (e) => {
						var t = {};
						for (var n in s) t[n] = s[n].read(e);
						return r(e), t;
					},
					toWireType: (e, t) => {
						for (var o in s) if (!(o in t) && !s[o].optional) throw TypeError(`Missing field: "${o}"`);
						var c;
						for (o in a && !e ? (c = Se(i), Te(c, i)) : (c = n(), e && e.push(r, c)), s) s[o].write(c, t[o]);
						return c;
					},
					readValueFromPointer: M,
					usesDestructor: !a,
					argStackAlloc: a
				}];
			});
		},
		X: () => {},
		ja: (e, t, n, r) => {
			t = U(t), z(e, {
				name: t,
				fromWireType: function(e) {
					return !!e;
				},
				toWireType: function(e, t) {
					return t ? n : r;
				},
				readValueFromPointer: function(e) {
					return this.fromWireType(H[e]);
				}
			});
		},
		qa: (e, t, n, r, i, a, o, s, c, l, u, d, f) => {
			u = U(u), a = Y(i, a), s && (s = Y(o, s)), l && (l = Y(c, l)), f = Y(d, f);
			var p = nt(u);
			tt(p, function() {
				ot(`Cannot construct ${u} due to unbound types`, [r]);
			}), V([
				e,
				t,
				n
			], r ? [r] : [], (t) => {
				t = t[0];
				var n, i;
				r ? (n = t.registeredClass, i = n.instancePrototype) : i = G.prototype;
				var o = Je(u, function() {
					var e = [...arguments];
					if (Object.getPrototypeOf(this) !== c) throw new I(`Use 'new' to construct ${u}`);
					if (d.constructor_body === void 0) throw new I(`${u} has no accessible constructor`);
					var t = d.constructor_body[e.length];
					if (t === void 0) throw new I(`Tried to invoke ctor of ${u} with invalid number of parameters (${e.length}) - expected (${Object.keys(d.constructor_body).toString()}) parameters instead!`);
					return t.apply(this, e);
				}), c = Object.create(i, { constructor: { value: o } });
				o.prototype = c;
				var d = new Pe(u, o, c, f, n, a, s, l);
				if (d.baseClass) {
					var m;
					(m = d.baseClass).__derivedClasses != null || (m.__derivedClasses = []), d.baseClass.__derivedClasses.push(d);
				}
				var h = new qe(u, d, !0, !1, !1), g = new qe(u + "*", d, !1, !1, !1), _ = new qe(u + " const*", d, !1, !0, !1);
				return We[e] = {
					pointerType: g,
					constPointerType: _
				}, rt(p, o), [
					h,
					g,
					_
				];
			});
		},
		pa: (e, t, n, r, i, a) => {
			var o = dt(t, n);
			i = Y(r, i), V([], [e], (e) => {
				e = e[0];
				var n = `constructor ${e.name}`;
				if (e.registeredClass.constructor_body === void 0 && (e.registeredClass.constructor_body = []), e.registeredClass.constructor_body[t - 1] !== void 0) throw new I(`Cannot register multiple constructors with identical number of parameters (${t - 1}) for class '${e.name}'! Overload resolution is currently only performed using the parameter count, not actual type info!`);
				return e.registeredClass.constructor_body[t - 1] = () => {
					ot(`Cannot construct ${e.name} due to unbound types`, o);
				}, V([], o, (r) => (r.splice(1, 0, null), e.registeredClass.constructor_body[t - 1] = ut(n, r, null, i, a), [])), [];
			});
		},
		G: (e, t, n, r, i, a, o, s, c) => {
			var l = dt(n, r);
			t = U(t), t = ft(t), a = Y(i, a), V([], [e], (e) => {
				e = e[0];
				var r = `${e.name}.${t}`;
				t.startsWith("@@") && (t = Symbol[t.substring(2)]), s && e.registeredClass.pureVirtualFunctions.push(t);
				function i() {
					ot(`Cannot call ${r} due to unbound types`, l);
				}
				var u = e.registeredClass.instancePrototype, d = u[t];
				return d === void 0 || d.overloadTable === void 0 && d.className !== e.name && d.argCount === n - 2 ? (i.argCount = n - 2, i.className = e.name, u[t] = i) : ($e(u, t, r), u[t].overloadTable[n - 2] = i), V([], l, (i) => {
					var s = ut(r, i, e, a, o, c);
					return u[t].overloadTable === void 0 ? (s.argCount = n - 2, u[t] = s) : u[t].overloadTable[n - 2] = s, [];
				}), [];
			});
		},
		ha: (e) => z(e, ht),
		R: (e, t, n) => {
			t = U(t), z(e, {
				name: t,
				fromWireType: (e) => e,
				toWireType: (e, t) => t,
				readValueFromPointer: vt(t, n)
			});
		},
		S: (e, t, n, r, i, a, o) => {
			var s = dt(t, n);
			e = U(e), e = ft(e), i = Y(r, i), tt(e, function() {
				ot(`Cannot call ${e} due to unbound types`, s);
			}, t - 1), V([], s, (n) => {
				var r = [n[0], null].concat(n.slice(1));
				return rt(e, ut(e, r, null, i, a, o), t - 1), [];
			});
		},
		y: (e, t, n, r, i) => {
			t = U(t);
			let a = r === 0, o = (e) => e;
			if (a) {
				var s = 32 - 8 * n;
				o = (e) => e << s >>> s, i = o(i);
			}
			z(e, {
				name: t,
				fromWireType: o,
				toWireType: (e, t) => t,
				readValueFromPointer: xt(t, n, r !== 0)
			});
		},
		la: (e, t, n, r) => {
			n = U(n), r = U(r), V([], [e, t], (e) => (St(e[0].registeredClass.instancePrototype, n, r), []));
		},
		u: (e, t, n) => {
			var r = [
				Int8Array,
				Uint8Array,
				Int16Array,
				Uint16Array,
				Int32Array,
				Uint32Array,
				Float32Array,
				Float64Array,
				Uint8ClampedArray
			][t];
			function i(e) {
				var t = E[e >> 2], n = E[e + 4 >> 2];
				return new r(b.buffer, n, t);
			}
			n = U(n), z(e, {
				name: n,
				fromWireType: i,
				readValueFromPointer: i
			}, { ignoreDuplicateRegistrations: !0 });
		},
		T: (e) => {
			z(e, Ct);
		},
		ia: (e, t) => {
			t = U(t), z(e, {
				name: t,
				fromWireType(e) {
					var t = E[e >> 2], n = Ot(e + 4, t, !0);
					return cn(e), n;
				},
				toWireType(e, t) {
					t instanceof ArrayBuffer && (t = new Uint8Array(t));
					var n, r = typeof t == "string";
					r || ArrayBuffer.isView(t) && t.BYTES_PER_ELEMENT == 1 || L("Cannot pass non-string to std::string"), n = r ? kt(t) : t.length;
					var i = sn(4 + n + 1), a = i + 4;
					return E[i >> 2] = n, r ? jt(t, a, n + 1) : H.set(t, a), i;
				},
				readValueFromPointer: M
			});
		},
		M: (e, t, n) => {
			n = U(n);
			var r, i, a;
			t === 2 ? (r = Nt, i = Lt, a = Ft) : (r = Pt, i = Rt, a = It), z(e, {
				name: n,
				fromWireType: (e) => {
					var n = E[e >> 2], i = r(e + 4, n * t, !0);
					return cn(e), i;
				},
				toWireType: (e, r) => {
					typeof r != "string" && L(`Cannot pass non-string to C++ string type ${n}`);
					var o = a(r), s = sn(4 + o + t);
					return E[s >> 2] = o / t, i(r, s + 4, o + t), s;
				},
				readValueFromPointer: M
			});
		},
		D: (e, t, n, r, i, a, o, s) => {
			N[e] = {
				name: U(t),
				rawConstructor: Y(n, r),
				rawDestructor: Y(i, a),
				valueSize: o,
				isTrivial: !!s,
				fields: []
			};
		},
		W: (e, t, n, r, i, a, o, s, c, l) => {
			N[e].fields.push({
				fieldName: U(t),
				getterReturnTypeID: n,
				getter: Y(r, i),
				getterContext: a,
				setterArgumentTypeID: o,
				setter: Y(s, c),
				setterContext: l
			});
		},
		ka: (e, t) => {
			t = U(t), z(e, {
				isVoid: !0,
				name: t,
				fromWireType: () => {},
				toWireType: () => {}
			});
		},
		ea: () => {
			x = !1, zt = 0;
		},
		oa: (e, t, n) => {
			var r = _e(Gt(e, t)), i = r[0], a = r.slice(1), o = a.map((e) => e == ht ? Kt : e.readValueFromPointer.bind(e));
			e--;
			var s = (0, Ut[`${n}${i.isVoid ? "f" : "t"}${e}`])(...i.isVoid ? o : [i.toWireType.bind(i), ...o]);
			return Vt(Je(`methodCaller<(${a.map((e) => e.name)}) => ${i.name}>`, s));
		},
		ca: mt,
		C: (e) => e ? (e = Jt(e), q.toHandle(globalThis[e])) : q.toHandle(globalThis),
		Q: (e) => {
			e > 9 && (K[e + 1] += 1);
		},
		na: (e, t, n, r, i) => Bt[e](t, n, r, i),
		ma: (e) => {
			xe(q.toValue(e)), mt(e);
		},
		$: (e, t) => {
			if (Z.has(e) && (clearTimeout(Z.get(e)), Z.delete(e)), !t) return 0;
			var n = setTimeout(() => {
				Z.delete(e), $t(un, e, en());
			}, t);
			return Z.set(e, n), 0;
		},
		aa: (e) => {
			var t = H.length;
			e >>>= 0;
			var n = nn();
			if (e > n) return !1;
			for (var r = 1; r <= 4; r *= 2) {
				var i = t * (1 + .2 / r);
				if (i = Math.min(i, e + 0x6000000), rn(Math.min(n, tn(Math.max(e, i), 65536)))) return !0;
			}
			return !1;
		},
		_: function(e, t, n) {
			var r = C();
			try {
				return T(e)(t, n);
			} catch (e) {
				if (S(r), !(e instanceof g)) throw e;
				$(1, 0);
			}
		},
		J: function(e, t, n, r, i) {
			var a = C();
			try {
				return T(e)(t, n, r, i);
			} catch (e) {
				if (S(a), !(e instanceof g)) throw e;
				$(1, 0);
			}
		},
		O: function(e, t, n, r) {
			var i = C();
			try {
				return T(e)(t, n, r);
			} catch (e) {
				if (S(i), !(e instanceof g)) throw e;
				$(1, 0);
			}
		},
		B: function(e, t, n, r, i, a) {
			var o = C();
			try {
				return T(e)(t, n, r, i, a);
			} catch (e) {
				if (S(o), !(e instanceof g)) throw e;
				$(1, 0);
			}
		},
		b: function(e, t) {
			var n = C();
			try {
				return T(e)(t);
			} catch (e) {
				if (S(n), !(e instanceof g)) throw e;
				$(1, 0);
			}
		},
		A: function(e, t, n, r) {
			var i = C();
			try {
				return T(e)(t, n, r);
			} catch (e) {
				if (S(i), !(e instanceof g)) throw e;
				$(1, 0);
			}
		},
		h: function(e, t, n) {
			var r = C();
			try {
				return T(e)(t, n);
			} catch (e) {
				if (S(r), !(e instanceof g)) throw e;
				$(1, 0);
			}
		},
		E: function(e, t, n, r, i) {
			var a = C();
			try {
				return T(e)(t, n, r, i);
			} catch (e) {
				if (S(a), !(e instanceof g)) throw e;
				$(1, 0);
			}
		},
		g: function(e, t, n, r) {
			var i = C();
			try {
				return T(e)(t, n, r);
			} catch (e) {
				if (S(i), !(e instanceof g)) throw e;
				$(1, 0);
			}
		},
		k: function(e, t, n, r, i) {
			var a = C();
			try {
				return T(e)(t, n, r, i);
			} catch (e) {
				if (S(a), !(e instanceof g)) throw e;
				$(1, 0);
			}
		},
		n: function(e, t, n, r, i, a) {
			var o = C();
			try {
				return T(e)(t, n, r, i, a);
			} catch (e) {
				if (S(o), !(e instanceof g)) throw e;
				$(1, 0);
			}
		},
		L: function(e, t, n, r, i, a, o) {
			var s = C();
			try {
				return T(e)(t, n, r, i, a, o);
			} catch (e) {
				if (S(s), !(e instanceof g)) throw e;
				$(1, 0);
			}
		},
		P: function(e, t, n, r, i, a, o) {
			var s = C();
			try {
				return T(e)(t, n, r, i, a, o);
			} catch (e) {
				if (S(s), !(e instanceof g)) throw e;
				$(1, 0);
			}
		},
		F: function(e, t, n, r, i, a, o, s) {
			var c = C();
			try {
				return T(e)(t, n, r, i, a, o, s);
			} catch (e) {
				if (S(c), !(e instanceof g)) throw e;
				$(1, 0);
			}
		},
		z: function(e, t, n, r, i, a, o, s, c) {
			var l = C();
			try {
				return T(e)(t, n, r, i, a, o, s, c);
			} catch (e) {
				if (S(l), !(e instanceof g)) throw e;
				$(1, 0);
			}
		},
		V: function(e, t, n, r, i) {
			var a = C();
			try {
				return vn(e, t, n, r, i);
			} catch (e) {
				if (S(a), !(e instanceof g)) throw e;
				$(1, 0);
			}
		},
		c: function(e) {
			var t = C();
			try {
				T(e)();
			} catch (e) {
				if (S(t), !(e instanceof g)) throw e;
				$(1, 0);
			}
		},
		j: function(e, t) {
			var n = C();
			try {
				T(e)(t);
			} catch (e) {
				if (S(n), !(e instanceof g)) throw e;
				$(1, 0);
			}
		},
		Y: function(e, t, n) {
			var r = C();
			try {
				T(e)(t, n);
			} catch (e) {
				if (S(r), !(e instanceof g)) throw e;
				$(1, 0);
			}
		},
		d: function(e, t, n) {
			var r = C();
			try {
				T(e)(t, n);
			} catch (e) {
				if (S(r), !(e instanceof g)) throw e;
				$(1, 0);
			}
		},
		N: function(e, t, n, r, i, a, o, s, c) {
			var l = C();
			try {
				T(e)(t, n, r, i, a, o, s, c);
			} catch (e) {
				if (S(l), !(e instanceof g)) throw e;
				$(1, 0);
			}
		},
		H: function(e, t, n, r, i) {
			var a = C();
			try {
				T(e)(t, n, r, i);
			} catch (e) {
				if (S(a), !(e instanceof g)) throw e;
				$(1, 0);
			}
		},
		f: function(e, t, n, r) {
			var i = C();
			try {
				T(e)(t, n, r);
			} catch (e) {
				if (S(i), !(e instanceof g)) throw e;
				$(1, 0);
			}
		},
		I: function(e, t, n, r, i, a, o) {
			var s = C();
			try {
				T(e)(t, n, r, i, a, o);
			} catch (e) {
				if (S(s), !(e instanceof g)) throw e;
				$(1, 0);
			}
		},
		l: function(e, t, n, r, i) {
			var a = C();
			try {
				T(e)(t, n, r, i);
			} catch (e) {
				if (S(a), !(e instanceof g)) throw e;
				$(1, 0);
			}
		},
		Z: function(e, t, n, r, i, a, o, s) {
			var c = C();
			try {
				T(e)(t, n, r, i, a, o, s);
			} catch (e) {
				if (S(c), !(e instanceof g)) throw e;
				$(1, 0);
			}
		},
		o: function(e, t, n, r, i, a) {
			var o = C();
			try {
				T(e)(t, n, r, i, a);
			} catch (e) {
				if (S(o), !(e instanceof g)) throw e;
				$(1, 0);
			}
		},
		r: function(e, t, n, r, i, a, o) {
			var s = C();
			try {
				T(e)(t, n, r, i, a, o);
			} catch (e) {
				if (S(s), !(e instanceof g)) throw e;
				$(1, 0);
			}
		},
		x: function(e, t, n, r, i, a, o, s) {
			var c = C();
			try {
				T(e)(t, n, r, i, a, o, s);
			} catch (e) {
				if (S(c), !(e instanceof g)) throw e;
				$(1, 0);
			}
		},
		q: function(e, t, n, r, i, a, o, s, c) {
			var l = C();
			try {
				T(e)(t, n, r, i, a, o, s, c);
			} catch (e) {
				if (S(l), !(e instanceof g)) throw e;
				$(1, 0);
			}
		},
		v: function(e, t, n, r, i, a, o, s, c, l) {
			var u = C();
			try {
				T(e)(t, n, r, i, a, o, s, c, l);
			} catch (e) {
				if (S(u), !(e instanceof g)) throw e;
				$(1, 0);
			}
		},
		p: function(e, t, n, r, i, a, o, s, c, l, u) {
			var d = C();
			try {
				T(e)(t, n, r, i, a, o, s, c, l, u);
			} catch (e) {
				if (S(d), !(e instanceof g)) throw e;
				$(1, 0);
			}
		},
		w: (e) => e,
		da: Zt
	}, Cn = await async function() {
		function e(e) {
			return Cn = e.exports, xn(Cn), te(), Cn;
		}
		var t = ue(), n = r.instantiateWasm;
		if (n) return new Promise((r) => {
			n(t, (t, n) => {
				r(e(t));
			});
		});
		y != null || (y = ae());
		var i = await le(p, y, t);
		return i.module, e(i.instance);
	}();
	return await async function() {
		var e;
		ne();
		var t = r.setStatus;
		t && (t("Running..."), await new Promise((e) => setTimeout(e, 1)), setTimeout(t, 1, "")), m || (re(), (e = r.onRuntimeInitialized) == null || e.call(r), ie());
	}(), r;
}
// src/reader/index.ts
function D(e) {
	return m(E, e);
}
function O() {
	return oe(E);
}
function k(e) {
	return D({
		overrides: e,
		equalityFn: Object.is,
		fireImmediately: !0
	});
}
function A(e) {
	D({
		overrides: e,
		equalityFn: Object.is,
		fireImmediately: !1
	});
}
async function j(e, t) {
	return le(E, e, t);
}
async function ve(e, t) {
	return j(e, t);
}
async function ye(e, t) {
	return j(e, t);
}
var be = "98354cd653ca45dd875673c34ab4b0e995672f3eda758d6ab79a1ed8b77811f1";
export { pe as BARCODE_FORMATS, h as BARCODE_HRI_LABELS, fe as BARCODE_META_FORMATS, d as BARCODE_SYMBOLOGIES, p as BINARIZERS, te as CHARACTER_SETS, se as CONTENT_TYPES, t as CREATABLE_BARCODE_FORMATS, g as EAN_ADD_ON_SYMBOLS, b as GS1_BARCODE_FORMATS, f as INDUSTRIAL_BARCODE_FORMATS, r as LINEAR_BARCODE_FORMATS, n as MATRIX_BARCODE_FORMATS, l as READABLE_BARCODE_FORMATS, ie as RETAIL_BARCODE_FORMATS, v as TEXT_MODES, ce as ZXING_CPP_COMMIT, be as ZXING_WASM_SHA256, ne as ZXING_WASM_VERSION, e as barcodeFormats, de as binarizers, ee as characterSets, y as contentTypes, ae as defaultReaderOptions, _ as eanAddOnSymbols, re as encodeFormat, s as encodeFormats, c as formatToLabel, u as formatToSymbology, k as getZXingModule, i as linearBarcodeFormats, a as matrixBarcodeFormats, D as prepareZXingModule, O as purgeZXingModule, j as readBarcodes, ye as readBarcodesFromImageData, ve as readBarcodesFromImageFile, A as setZXingModuleOverrides, o as symbologyToFormats, ue as textModes };
