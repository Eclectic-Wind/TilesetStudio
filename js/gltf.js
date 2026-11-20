// glTF 2.0 (.glb) exchange for models, bones and animation clips, so a model can go to Blender and a refined one can come back.
//
// Axes: Studio is X east, Y south (depth), Z up; glTF is Y up, so Studio (x, y, z) is glTF (x, z, -y). That is Blender's own
// mapping, so Studio's axes read the same as Blender's. Distances: `scale` is pixels per glTF unit.
//
// Base colours (f.col): written as one plain material per colour (one primitive per colour, all on the model's vertices); read from the
// material's base colour, vertex colours and base colour texture.
//
// Rig: a Studio bone turns about its head and moves by `pos`; its children ride along (see rig.js). That is exactly a glTF joint whose
// local translation is (head - parent head) + pos and whose local rotation is the bone's turn, with the inverse bind matrix a plain
// translation by -head. A bound model exports as a mesh skinned with its deform weights (automatic or painted; 100% to its bone if rigid).
// Reading goes the other way and accepts any rig: each skinned mesh stays one model, bound to the bone with most weight, and keeps
// its skin weights as painted weights. Bones rest in their bind pose. A mesh under a bone, or one an animation moves without an
// armature (each animated node that carries a model becomes a bone), follows its bone rigidly. Clips are sampled per frame from the
// whole node hierarchy, so scaled or animated armature objects and nodes between bones come out right.
"use strict";
(function () {
	const G = (TS.Gltf = {});
	const Rig = TS.Rig, Mesh = TS.Mesh, v3 = TS.v3, m3 = Rig.mat3;

	// --- small maths: Studio axes <-> glTF axes, quaternions, 4x4 (column-major) ---
	const C = [[1, 0, 0], [0, 0, 1], [0, -1, 0]], Ct = m3.transpose(C); // Studio -> glTF as a rotation
	const toG = (p) => [p[0], p[2], -p[1]];
	const toS = (p) => [p[0], -p[2], p[1]];
	const toGRot = (r) => m3.mul(m3.mul(C, r), Ct); // a Studio rotation expressed in glTF axes
	const toSRot = (r) => m3.mul(m3.mul(Ct, r), C);
	const I3 = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];

	const quatFromMat = (m) => {
		const t = m[0][0] + m[1][1] + m[2][2];
		let x, y, z, w, s;
		if (t > 0) { s = Math.sqrt(t + 1) * 2; w = s / 4; x = (m[2][1] - m[1][2]) / s; y = (m[0][2] - m[2][0]) / s; z = (m[1][0] - m[0][1]) / s; }
		else if (m[0][0] > m[1][1] && m[0][0] > m[2][2]) { s = Math.sqrt(1 + m[0][0] - m[1][1] - m[2][2]) * 2; w = (m[2][1] - m[1][2]) / s; x = s / 4; y = (m[0][1] + m[1][0]) / s; z = (m[0][2] + m[2][0]) / s; }
		else if (m[1][1] > m[2][2]) { s = Math.sqrt(1 + m[1][1] - m[0][0] - m[2][2]) * 2; w = (m[0][2] - m[2][0]) / s; x = (m[0][1] + m[1][0]) / s; y = s / 4; z = (m[1][2] + m[2][1]) / s; }
		else { s = Math.sqrt(1 + m[2][2] - m[0][0] - m[1][1]) * 2; w = (m[1][0] - m[0][1]) / s; x = (m[0][2] + m[2][0]) / s; y = (m[1][2] + m[2][1]) / s; z = s / 4; }
		const l = Math.hypot(x, y, z, w) || 1;
		return [x / l, y / l, z / l, w / l];
	};
	const matFromQuat = ([x, y, z, w]) => {
		const l = Math.hypot(x, y, z, w) || 1; x /= l; y /= l; z /= l; w /= l;
		return [[1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)], [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)], [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)]];
	};
	const slerp = (a, b, t) => {
		let d = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];
		if (d < 0) { b = b.map((v) => -v); d = -d; }
		if (d > 0.9995) { const o = a.map((v, i) => v + (b[i] - v) * t), l = Math.hypot(...o); return o.map((v) => v / l); }
		const th = Math.acos(d), s = Math.sin(th), k1 = Math.sin((1 - t) * th) / s, k2 = Math.sin(t * th) / s;
		return a.map((v, i) => v * k1 + b[i] * k2);
	};
	const mat4Mul = (a, b) => { const o = new Array(16).fill(0); for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) o[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k]; return o; };
	const mat4FromTRS = (t, q, s) => {
		const r = matFromQuat(q), o = new Array(16).fill(0);
		for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) o[j * 4 + i] = r[i][j] * s[j];
		o[12] = t[0]; o[13] = t[1]; o[14] = t[2]; o[15] = 1;
		return o;
	};
	const mat4Apply = (m, p) => [m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12], m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13], m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14]];
	const mat4Rot = (m) => { const s = [0, 1, 2].map((c) => Math.hypot(m[c * 4], m[c * 4 + 1], m[c * 4 + 2]) || 1); return [0, 1, 2].map((i) => [0, 1, 2].map((j) => m[j * 4 + i] / s[j])); };
	const mat4Decompose = (m) => [[m[12], m[13], m[14]], quatFromMat(mat4Rot(m)), [0, 1, 2].map((c) => Math.hypot(m[c * 4], m[c * 4 + 1], m[c * 4 + 2]))];
	const mat4Inv = (m) => { // an affine 4x4 (in double precision; scales of 0.01 and 100 are common)
		const a = [[m[0], m[4], m[8]], [m[1], m[5], m[9]], [m[2], m[6], m[10]]];
		const c = (i, j) => a[(j + 1) % 3][(i + 1) % 3] * a[(j + 2) % 3][(i + 2) % 3] - a[(j + 1) % 3][(i + 2) % 3] * a[(j + 2) % 3][(i + 1) % 3];
		const det = a[0][0] * c(0, 0) + a[0][1] * c(1, 0) + a[0][2] * c(2, 0) || 1e-12, o = new Array(16).fill(0);
		for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) o[j * 4 + i] = c(i, j) / det;
		for (let i = 0; i < 3; i++) o[12 + i] = -(o[i] * m[12] + o[4 + i] * m[13] + o[8 + i] * m[14]);
		o[15] = 1;
		return o;
	};

	// ======================================================================= writing

	// objects: Studio models; anim: S.anim (bones, bind, clips). opts: {scale, rig (default true), allBones}.
	// Returns an ArrayBuffer holding a .glb.
	G.write = function (objects, anim, opts = {}) {
		if (!objects.length) throw new Error("There are no models to export.");
		const scale = opts.scale > 0 ? opts.scale : 1;
		const useRig = opts.rig !== false && anim && anim.bones && anim.bones.length > 0;

		// Bones to take: those the exported models follow (and their parents), or all of them when everything is exported.
		let bones = [];
		if (useRig) {
			const need = new Set();
			if (opts.allBones) anim.bones.forEach((b) => need.add(b.id));
			for (const o of objects) {
				for (let b = Rig.bone(anim, anim.bind[o.id]), n = 0; b && n < 1000; n++, b = b.parent && Rig.bone(anim, b.parent)) need.add(b.id);
				const sk = Rig.skinWeights(anim, o); // a deforming model needs its whole skeleton, children of its bone included
				if (sk) sk.list.forEach((b) => need.add(b.id));
			}
			bones = Rig.ordered(anim).filter((b) => need.has(b.id));
		}
		const boneIdx = new Map(bones.map((b, i) => [b.id, i]));
		const parentOf = (b) => { for (let p = b.parent && Rig.bone(anim, b.parent); p; p = p.parent && Rig.bone(anim, p.parent)) if (boneIdx.has(p.id)) return p; return null; };

		const chunks = [], views = [], accessors = [];
		let offset = 0;
		const addView = (bytes, target) => {
			const pad = (4 - (bytes.length % 4)) % 4, padded = new Uint8Array(bytes.length + pad);
			padded.set(bytes);
			views.push(Object.assign({ buffer: 0, byteOffset: offset, byteLength: bytes.length }, target ? { target } : {}));
			chunks.push(padded); offset += padded.length;
			return views.length - 1;
		};
		const addAcc = (arr, type, componentType, count, target, extra) => {
			accessors.push(Object.assign({ bufferView: addView(new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength), target), componentType, count, type }, extra));
			return accessors.length - 1;
		};
		const F = 5126, U16 = 5123, U32 = 5125;

		const nodes = [], sceneNodes = [];
		// joints first
		bones.forEach((b) => {
			const par = parentOf(b), h = b.head, hp = par ? par.head : [0, 0, 0];
			nodes.push({ name: b.name, translation: toG(v3.sub(h, hp)).map((v) => v / scale), extras: { studioBone: { id: b.id, tail: b.tail.slice() } } });
		});
		bones.forEach((b, i) => {
			const par = parentOf(b);
			if (par) (nodes[boneIdx.get(par.id)].children = nodes[boneIdx.get(par.id)].children || []).push(i); else sceneNodes.push(i);
		});

		let skin = null;
		if (bones.length) {
			const ibm = new Float32Array(bones.length * 16);
			bones.forEach((b, i) => { const m = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, ...toG(b.head).map((v) => -v / scale), 1]; ibm.set(m, i * 16); });
			skin = { joints: bones.map((_, i) => i), inverseBindMatrices: addAcc(ibm, "MAT4", F, bones.length) };
		}

		const meshes = [], materials = [], matOf = new Map();
		const materialFor = (hex) => { // a base colour -> a plain material of that colour (glTF colours are linear)
			if (!matOf.has(hex)) {
				const rgb = Mesh.faceColour({ col: hex }).map(toLin);
				materials.push({ name: "Base " + hex, pbrMetallicRoughness: { baseColorFactor: [...rgb, 1], metallicFactor: 0, roughnessFactor: 0.8 } });
				matOf.set(hex, materials.length - 1);
			}
			return matOf.get(hex);
		};
		for (const o of objects) {
			const tris = Mesh.triangles(o);
			if (!tris.length) continue; // lines and points have no glTF counterpart worth keeping
			const pos = new Float32Array(o.verts.length * 3), min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
			o.verts.forEach((p, i) => { const g = toG(p).map((v) => v / scale); pos.set(g, i * 3); for (let k = 0; k < 3; k++) { min[k] = Math.min(min[k], g[k]); max[k] = Math.max(max[k], g[k]); } });
			const attributes = { POSITION: addAcc(pos, "VEC3", F, o.verts.length, 34962, { min, max }) };
			const bone = useRig && Rig.bone(anim, anim.bind[o.id]);
			if (bone && boneIdx.has(bone.id)) {
				const j = new Uint16Array(o.verts.length * 4), w = new Float32Array(o.verts.length * 4);
				// A deforming model exports its skin weights (the automatic ones and anything painted): each vertex's four strongest bones.
				const sk = Rig.skinWeights(anim, o);
				for (let i = 0; i < o.verts.length; i++) {
					const top = sk ? sk.weights[i].map((x, k) => [x, k]).filter(([x, k]) => x > 0 && boneIdx.has(sk.list[k].id)).sort((p, q) => q[0] - p[0]).slice(0, 4) : [];
					const sum = top.reduce((s, [x]) => s + x, 0);
					if (!top.length || sum <= 0) { j[i * 4] = boneIdx.get(bone.id); w[i * 4] = 1; continue; }
					top.forEach(([x, k], n) => { j[i * 4 + n] = boneIdx.get(sk.list[k].id); w[i * 4 + n] = x / sum; });
				}
				attributes.JOINTS_0 = addAcc(j, "VEC4", U16, o.verts.length, 34962);
				attributes.WEIGHTS_0 = addAcc(w, "VEC4", F, o.verts.length, 34962);
			}
			// One primitive per base colour (f.col), all on the same vertices; a face with no colour gets no material.
			const byCol = new Map();
			for (const t of tris) { const c = o.faces[t.face].col || ""; if (!byCol.has(c)) byCol.set(c, []); byCol.get(c).push(t); }
			const primitives = [...byCol].map(([c, list]) => {
				const idx = new Uint32Array(list.length * 3);
				list.forEach((t, i) => idx.set([t.a, t.b, t.c], i * 3));
				const prim = { attributes, indices: addAcc(idx, "SCALAR", U32, idx.length, 34963), mode: 4 };
				if (c) prim.material = materialFor(c);
				return prim;
			});
			meshes.push({ name: o.name, primitives });
			// Everything Studio knows about the model that glTF has no place for, so it can come back whole.
			const extra = {};
			for (const k of Object.keys(o)) if (!["id", "name", "verts", "faces", "lines", "hidden"].includes(k)) extra[k] = o[k];
			const studio = { props: extra, counts: { verts: o.verts.length, tris: tris.length }, faces: o.faces.map((f) => Object.assign({}, f)) };
			const node = { name: o.name, mesh: meshes.length - 1, extras: { studio } };
			if (bone && boneIdx.has(bone.id)) node.skin = 0;
			nodes.push(node); sceneNodes.push(nodes.length - 1);
		}
		if (!meshes.length) throw new Error("None of these models has a surface to export (glTF needs faces).");

		// Clips: every frame sampled for every bone that has keys.
		const animations = [];
		if (bones.length) for (const clip of anim.clips || []) {
			const animated = bones.filter((b) => (clip.tracks[b.id] || []).length);
			if (!animated.length) continue;
			const n = clip.frames, fps = clip.fps || 8, times = new Float32Array(n).map((_, f) => f / fps);
			const input = addAcc(times, "SCALAR", F, n, undefined, { min: [0], max: [times[n - 1]] });
			const samplers = [], channels = [];
			for (const b of animated) {
				const par = parentOf(b), hp = par ? par.head : [0, 0, 0], rest = v3.sub(b.head, hp);
				const tr = new Float32Array(n * 3), rt = new Float32Array(n * 4);
				let prev = null;
				for (let f = 0; f < n; f++) {
					const pose = Rig.localPose(clip, b.id, f);
					tr.set(toG(v3.add(rest, pose.pos)).map((v) => v / scale), f * 3);
					let q = quatFromMat(toGRot(Rig.eulerToMat(pose.rot)));
					if (prev && prev[0] * q[0] + prev[1] * q[1] + prev[2] * q[2] + prev[3] * q[3] < 0) q = q.map((v) => -v);
					rt.set(q, f * 4); prev = q;
				}
				samplers.push({ input, output: addAcc(tr, "VEC3", F, n), interpolation: "LINEAR" });
				channels.push({ sampler: samplers.length - 1, target: { node: boneIdx.get(b.id), path: "translation" } });
				samplers.push({ input, output: addAcc(rt, "VEC4", F, n), interpolation: "LINEAR" });
				channels.push({ sampler: samplers.length - 1, target: { node: boneIdx.get(b.id), path: "rotation" } });
			}
			animations.push({ name: clip.name, channels, samplers, extras: { studioClip: { fps, frames: n } } });
		}

		const json = { asset: { version: "2.0", generator: "Tileset Studio" }, scene: 0, scenes: [{ nodes: sceneNodes }], nodes, meshes, accessors, bufferViews: views, buffers: [{ byteLength: offset }] };
		if (skin) json.skins = [skin];
		if (materials.length) json.materials = materials;
		if (animations.length) json.animations = animations;
		const jsonBytes = new TextEncoder().encode(JSON.stringify(json)), jpad = (4 - (jsonBytes.length % 4)) % 4;
		const jlen = jsonBytes.length + jpad, total = 12 + 8 + jlen + 8 + offset;
		const out = new Uint8Array(total), dv = new DataView(out.buffer);
		dv.setUint32(0, 0x46546c67, true); dv.setUint32(4, 2, true); dv.setUint32(8, total, true);
		dv.setUint32(12, jlen, true); dv.setUint32(16, 0x4e4f534a, true);
		out.set(jsonBytes, 20); out.fill(0x20, 20 + jsonBytes.length, 20 + jlen);
		let p = 20 + jlen;
		dv.setUint32(p, offset, true); dv.setUint32(p + 4, 0x004e4942, true); p += 8;
		for (const c of chunks) { out.set(c, p); p += c.length; }
		return out.buffer;
	};

	// ======================================================================= reading

	const COMPS = { 5120: [1, Int8Array, "getInt8"], 5121: [1, Uint8Array, "getUint8"], 5122: [2, Int16Array, "getInt16"], 5123: [2, Uint16Array, "getUint16"], 5125: [4, Uint32Array, "getUint32"], 5126: [4, Float32Array, "getFloat32"] };
	const NCOMP = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 };

	// A file the .gltf points at, from those picked with it (by name: a picked file has no folder, so "textures/wood.png" is "wood.png").
	const sideFile = (files, uri) => {
		if (!files || !uri) return null;
		let name = uri;
		try { name = decodeURIComponent(uri); } catch (e) { /* a stray % is left as it is */ }
		return files[name] || files[name.split(/[\\/]/).pop()] || null;
	};
	function parseContainer(buf, files) {
		const dv = new DataView(buf), td = new TextDecoder();
		if (buf.byteLength >= 12 && dv.getUint32(0, true) === 0x46546c67) {
			let json = null, bin = null;
			for (let p = 12; p + 8 <= buf.byteLength;) {
				const len = dv.getUint32(p, true), type = dv.getUint32(p + 4, true), body = buf.slice(p + 8, p + 8 + len);
				if (type === 0x4e4f534a) json = JSON.parse(td.decode(body)); else if (type === 0x004e4942 && !bin) bin = body;
				p += 8 + len + ((4 - (len % 4)) % 4);
			}
			if (!json) throw new Error("This .glb has no scene data.");
			return { json, bufs: [bin] };
		}
		const json = JSON.parse(td.decode(buf)), bufs = (json.buffers || []).map((b) => {
			const m = /^data:[^;,]*;base64,(.*)$/s.exec(b.uri || "");
			if (!m) { const f = sideFile(files, b.uri); if (f) return f; throw new Error(`This .gltf keeps its data in “${b.uri}”. Pick that file with the .gltf (or export as “glTF Binary (.glb)”).`); }
			const bin = atob(m[1]), arr = new Uint8Array(bin.length);
			for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
			return arr.buffer;
		});
		return { json, bufs };
	}

	// An accessor as {data: array of numbers (flat), n: components per element, count}.
	function readAccessor(gl, bufs, index) {
		const a = gl.accessors[index];
		if (!a) throw new Error("This file points at data that is missing.");
		if (a.sparse) throw new Error("Sparse accessors are not supported.");
		const [size, , getter] = COMPS[a.componentType], n = NCOMP[a.type], count = a.count;
		const out = new Array(count * n);
		if (a.bufferView === undefined) return { data: out.fill(0), n, count };
		const view = gl.bufferViews[a.bufferView], buf = bufs[view.buffer || 0];
		if (!buf) throw new Error("This file's binary data is missing.");
		const dv = new DataView(buf), base = (view.byteOffset || 0) + (a.byteOffset || 0), stride = view.byteStride || size * n;
		const norm = a.normalized ? { 5120: 127, 5121: 255, 5122: 32767, 5123: 65535 }[a.componentType] : 0;
		for (let i = 0; i < count; i++) for (let k = 0; k < n; k++) {
			let v = dv[getter](base + i * stride + k * size, true);
			if (norm) v = Math.max(v / norm, -1);
			out[i * n + k] = v;
		}
		return { data: out, n, count };
	}

	// --- base colours: each triangle gets its material's colour (times its vertex colours and its texture under it), kept on the
	// face as f.col for reference only ---
	const toLin = (c) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
	const toSrgb = (c) => (c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055);
	const TEX_MAX = 1024; // textures are only sampled for a colour per face: a big one is read smaller

	// The file's images, decoded: [ImageData | null] by image index. Decoding is async, so this runs before G.read, which takes the
	// result as opts.images. A picture that can't be read is null (its faces keep the material colour).
	G.images = async function (buffer, files) {
		let gl, bufs;
		try { ({ json: gl, bufs } = parseContainer(buffer, files)); } catch (e) { return []; }
		return Promise.all((gl.images || []).map(async (im) => {
			try {
				let blob;
				if (im.bufferView !== undefined) {
					const v = gl.bufferViews[im.bufferView];
					blob = new Blob([new Uint8Array(bufs[v.buffer || 0], v.byteOffset || 0, v.byteLength)], { type: im.mimeType || "image/png" });
				} else if (/^data:/.test(im.uri || "")) blob = await (await fetch(im.uri)).blob();
				else { const f = sideFile(files, im.uri); if (!f) return null; blob = new Blob([f]); }
				const bmp = await createImageBitmap(blob), k = Math.min(1, TEX_MAX / Math.max(bmp.width, bmp.height));
				const c = document.createElement("canvas");
				c.width = Math.max(1, Math.round(bmp.width * k)); c.height = Math.max(1, Math.round(bmp.height * k));
				const g = c.getContext("2d");
				g.drawImage(bmp, 0, 0, c.width, c.height);
				return g.getImageData(0, 0, c.width, c.height);
			} catch (e) { return null; }
		}));
	};

	// A primitive's colour per triangle: (corners: 3 vertex indices of the primitive) -> "#rrggbb", or null when the primitive has no
	// material and no vertex colours (it has no base colour of its own then).
	function primColour(gl, bufs, prim, images) {
		const m = prim.material !== undefined && gl.materials ? gl.materials[prim.material] : null;
		const COL = prim.attributes.COLOR_0 !== undefined ? readAccessor(gl, bufs, prim.attributes.COLOR_0) : null;
		if (!m && !COL) return null;
		const pbr = (m && m.pbrMetallicRoughness) || {}, factor = pbr.baseColorFactor || [1, 1, 1, 1];
		const ti = pbr.baseColorTexture, tex = ti && gl.textures ? gl.textures[ti.index] : null, img = tex && tex.source !== undefined ? images[tex.source] : null;
		const uvAt = img ? prim.attributes["TEXCOORD_" + (ti.texCoord || 0)] : undefined, UV = uvAt !== undefined ? readAccessor(gl, bufs, uvAt) : null;
		const texel = (u, v) => { // wraps (glTF's default REPEAT); linear colour
			const w = img.width, h = img.height, x = (((Math.floor(u * w)) % w) + w) % w, y = (((Math.floor(v * h)) % h) + h) % h, i = (y * w + x) * 4;
			return [toLin(img.data[i] / 255), toLin(img.data[i + 1] / 255), toLin(img.data[i + 2] / 255)];
		};
		return (ids) => {
			const c = factor.slice(0, 3);
			if (COL) for (let k = 0; k < 3; k++) c[k] *= (COL.data[ids[0] * COL.n + k] + COL.data[ids[1] * COL.n + k] + COL.data[ids[2] * COL.n + k]) / 3;
			if (UV && img) { // the corners and the middle, averaged
				const uv = ids.map((i) => [UV.data[i * 2], UV.data[i * 2 + 1]]), mid = [(uv[0][0] + uv[1][0] + uv[2][0]) / 3, (uv[0][1] + uv[1][1] + uv[2][1]) / 3];
				const s = [...uv, mid, mid].map(([u, v]) => texel(u, v));
				for (let k = 0; k < 3; k++) c[k] *= s.reduce((a, t) => a + t[k], 0) / s.length;
			}
			return Mesh.colourHex(c.map(toSrgb));
		};
	}

	// opts: {scale (pixels per glTF unit), images (from G.images)}. Returns {objects, rig}; rig is null when the file has no bones or animation. Model ids
	// (1..) and bone ids ("b1"..) are the file's own and are re-numbered when added to a project.
	G.read = function (buffer, opts = {}) {
		const scale = opts.scale > 0 ? opts.scale : 1;
		const { json: gl, bufs } = parseContainer(buffer, opts.files);
		const nodes = gl.nodes || [];
		const parent = new Array(nodes.length).fill(-1);
		nodes.forEach((nd, i) => (nd.children || []).forEach((c) => { parent[c] = i; }));
		const local = nodes.map((nd) => (nd.matrix ? mat4Decompose(nd.matrix) : [nd.translation || [0, 0, 0], nd.rotation || [0, 0, 0, 1], nd.scale || [1, 1, 1]]));
		const world = new Array(nodes.length);
		const worldOf = (i) => world[i] || (world[i] = (parent[i] >= 0 ? mat4Mul(worldOf(parent[i]), mat4FromTRS(...local[i])) : mat4FromTRS(...local[i])));
		nodes.forEach((_, i) => worldOf(i));

		// Bones: the skins' joints, and the nodes an animation moves that carry a model (an object animation, such as a door swinging,
		// made without an armature).
		const isJoint = new Set();
		for (const s of gl.skins || []) for (const j of s.joints) if (nodes[j]) isJoint.add(j);
		const meshBelow = new Map(), hasMesh = (i, n = 0) => {
			if (!meshBelow.has(i)) meshBelow.set(i, nodes[i].mesh !== undefined || (n < 1000 && (nodes[i].children || []).some((c) => nodes[c] && hasMesh(c, n + 1))));
			return meshBelow.get(i);
		};
		for (const an of gl.animations || []) for (const c of an.channels || []) {
			const n = c.target && c.target.node;
			if (nodes[n] && (c.target.path === "translation" || c.target.path === "rotation") && hasMesh(n)) isJoint.add(n);
		}
		const jointOrder = [];
		const visit = (i) => { if (isJoint.has(i)) jointOrder.push(i); (nodes[i].children || []).forEach(visit); };
		nodes.forEach((_, i) => { if (parent[i] < 0) visit(i); });
		const nearestJoint = (i) => { for (let p = parent[i]; p >= 0; p = parent[p]) if (isJoint.has(p)) return p; return -1; };

		// Each bone's rest is its bind pose (the inverse of its inverse bind matrix), where the skinned vertices are; a bone with no bind
		// matrix rests where its node stands.
		const bindWorld = new Map(), skinIbm = new Map(); // node -> bind pose (glTF); skin -> [inverse bind matrix per joint] | null
		const sceneToMesh = new Map(); // skinned joint node -> matrix taking its scene space into its skin's mesh space
		for (const s of gl.skins || []) {
			let ibm = null;
			if (s.inverseBindMatrices !== undefined) { const d = readAccessor(gl, bufs, s.inverseBindMatrices).data; ibm = s.joints.map((_, k) => d.slice(k * 16, k * 16 + 16)); }
			skinIbm.set(s, ibm);
			s.joints.forEach((j, k) => { if (ibm && nodes[j] && !bindWorld.has(j)) bindWorld.set(j, mat4Inv(ibm[k])); });
			// The bind matrices are in the mesh's own space, which need not be the scene's: a Mixamo / Cinema 4D file keeps its skeleton
			// in centimetres and its mesh in metres. A joint's scene matrix times its inverse bind matrix is that mesh-to-scene step;
			// the skin's top joint gives it, and every posed joint is taken back through it (without, the hips jump 100x away).
			if (ibm) {
				const inSkin = new Set(s.joints);
				const k = s.joints.findIndex((j) => { if (!nodes[j]) return false; for (let p = parent[j]; p >= 0; p = parent[p]) if (inSkin.has(p)) return false; return true; });
				if (k >= 0) { const toMesh = mat4Inv(mat4Mul(worldOf(s.joints[k]), ibm[k])); s.joints.forEach((j) => { if (nodes[j] && !sceneToMesh.has(j)) sceneToMesh.set(j, toMesh); }); }
			}
		}
		for (const i of jointOrder) if (!bindWorld.has(i)) bindWorld.set(i, world[i]);

		const bones = [], boneOfNode = new Map();
		for (const i of jointOrder) {
			const head = toS(mat4Apply(bindWorld.get(i), [0, 0, 0])).map((v) => v * scale);
			const par = nearestJoint(i);
			const bone = Rig.newBone(nodes[i].name || "Bone " + (bones.length + 1), head, [head[0], head[1], head[2] + 8], par >= 0 ? boneOfNode.get(par).id : null);
			bone.id = "b" + (bones.length + 1);
			bones.push(bone); boneOfNode.set(i, bone);
		}
		// glTF keeps no tails. Blender writes each joint with its local +Y along the bone, so a tail goes that way: as far as the child
		// that sits on that line (the bone it connects to), else as long as its parent bone (hands, toes, the head). A file whose joints
		// don't follow that has its tails aimed at the first child. Bones only turn about their heads; the tail is for drawing and picking.
		const yAxis = (i) => { const m = bindWorld.get(i); return v3.norm(toS(v3.sub(mat4Apply(m, [0, 1, 0]), mat4Apply(m, [0, 0, 0])))); };
		const lenOf = new Map();
		for (const i of jointOrder) {
			const b = boneOfNode.get(i), kids = jointOrder.filter((k) => boneOfNode.get(k).parent === b.id).map((k) => boneOfNode.get(k));
			const dir = yAxis(i);
			let len = 0;
			for (const k of kids) {
				const d = v3.sub(k.head, b.head), along = v3.dot(d, dir);
				if (along > 1e-6 && along >= 0.99 * v3.len(d) && (!len || along < len)) len = along;
			}
			if (len) b.tail = v3.add(b.head, v3.scale(dir, len));
			else if (kids.length && kids.some((k) => v3.dist(k.head, b.head) > 1e-6)) b.tail = kids.find((k) => v3.dist(k.head, b.head) > 1e-6).head.slice();
			else {
				const pl = b.parent ? lenOf.get(b.parent) : 0;
				b.tail = v3.add(b.head, v3.scale(dir[0] || dir[1] || dir[2] ? dir : [0, 0, 1], pl ? pl * 0.6 : 8));
			}
			lenOf.set(b.id, v3.dist(b.head, b.tail));
		}

		// models
		const objects = [], bind = {}, paint = {}, rigid = {};
		let nextId = 1;
		gl.meshes && nodes.forEach((nd, ni) => {
			if (nd.mesh === undefined) return;
			const mesh = gl.meshes[nd.mesh], skin = nd.skin !== undefined ? gl.skins[nd.skin] : null;
			const pts = [], tris = [], triCol = [], joints = [], weights = [], baseOf = new Map(); // POSITION accessor -> its first vertex in pts
			// A negative scale (a mirrored object) turns the faces inside out; the winding is swapped back. A skinned mesh is placed by
			// its joints, not its node.
			const w = world[ni], mirrored = !skin && w[0] * (w[5] * w[10] - w[9] * w[6]) - w[4] * (w[1] * w[10] - w[9] * w[2]) + w[8] * (w[1] * w[6] - w[5] * w[2]) < 0;
			for (const prim of mesh.primitives) {
				const mode = prim.mode === undefined ? 4 : prim.mode;
				if (mode < 4 || !prim.attributes || prim.attributes.POSITION === undefined) continue;
				const P = readAccessor(gl, bufs, prim.attributes.POSITION), shared = baseOf.has(prim.attributes.POSITION); // Studio writes one primitive per base colour on the same vertices
				const base = shared ? baseOf.get(prim.attributes.POSITION) : pts.length;
				baseOf.set(prim.attributes.POSITION, base);
				if (!shared) for (let i = 0; i < P.count; i++) pts.push([P.data[i * 3], P.data[i * 3 + 1], P.data[i * 3 + 2]]);
				let ix;
				if (prim.indices !== undefined) ix = readAccessor(gl, bufs, prim.indices).data; else ix = Array.from({ length: P.count }, (_, i) => i);
				const local = [];
				if (mode === 4) for (let i = 0; i + 2 < ix.length; i += 3) local.push([ix[i], ix[i + 1], ix[i + 2]]);
				else if (mode === 5) for (let i = 0; i + 2 < ix.length; i++) local.push(i % 2 ? [ix[i + 1], ix[i], ix[i + 2]] : [ix[i], ix[i + 1], ix[i + 2]]);
				else for (let i = 1; i + 1 < ix.length; i++) local.push([ix[0], ix[i], ix[i + 1]]);
				const colour = primColour(gl, bufs, prim, opts.images || []);
				for (const t of local) { tris.push((mirrored ? [t[0], t[2], t[1]] : t).map((i) => i + base)); triCol.push(colour ? colour(t) : null); }
				if (shared) { /* its vertices (and their weights) are in already */ }
				else if (skin && prim.attributes.JOINTS_0 !== undefined && prim.attributes.WEIGHTS_0 !== undefined) {
					const J = readAccessor(gl, bufs, prim.attributes.JOINTS_0), W = readAccessor(gl, bufs, prim.attributes.WEIGHTS_0);
					for (let i = 0; i < P.count; i++) { joints.push([0, 1, 2, 3].map((k) => skin.joints[J.data[i * 4 + k]])); weights.push([0, 1, 2, 3].map((k) => W.data[i * 4 + k])); }
				} else for (let i = 0; i < P.count; i++) { joints.push([-1, -1, -1, -1]); weights.push([0, 0, 0, 0]); }
			}
			if (!tris.length) return;

			// Rest position of each vertex in Studio space: a skinned one in its bones' bind pose (where the bones rest), a model that
			// follows a bone where it sits when that bone is in its bind pose.
			const ibm = skin ? skinIbm.get(skin) : null, I4 = mat4FromTRS([0, 0, 0], [0, 0, 0, 1], [1, 1, 1]);
			const skinMat = new Map();
			const jointMat = (node) => {
				if (!skinMat.has(node)) { const k = skin.joints.indexOf(node); skinMat.set(node, mat4Mul(bindWorld.get(node), ibm ? ibm[k] : I4)); }
				return skinMat.get(node);
			};
			const fixed = !skin ? (isJoint.has(ni) ? ni : nearestJoint(ni)) : -1; // a model moved by a bone (or by its own animation)
			const placed = fixed >= 0 ? mat4Mul(mat4Mul(bindWorld.get(fixed), mat4Inv(world[fixed])), world[ni]) : world[ni];
			const rest = pts.map((p, i) => {
				let g;
				if (skin && weights[i][0] + weights[i][1] + weights[i][2] + weights[i][3] > 0) {
					g = [0, 0, 0];
					const wsum = weights[i].reduce((a, b) => a + b, 0);
					for (let k = 0; k < 4; k++) if (weights[i][k] > 0 && bindWorld.has(joints[i][k])) { const q = mat4Apply(jointMat(joints[i][k]), p); g = [g[0] + q[0] * weights[i][k] / wsum, g[1] + q[1] * weights[i][k] / wsum, g[2] + q[2] * weights[i][k] / wsum]; }
				} else g = mat4Apply(placed, p);
				return toS(g).map((v) => v * scale);
			});

			// A skinned mesh stays one model, bound to the bone holding the most weight, and keeps its weights as painted ones.
			let mainJoint = -1;
			if (skin) {
				const sum = new Map();
				weights.forEach((row, v) => row.forEach((w, k) => { if (w > 0) sum.set(joints[v][k], (sum.get(joints[v][k]) || 0) + w); }));
				let bw = 0;
				for (const [j, w] of sum) if (w > bw) { mainJoint = j; bw = w; }
			}
			const groups = new Map([[skin ? mainJoint : fixed, tris]]);
			const label = nd.name || mesh.name || "Model";
			const ex = nd.extras && nd.extras.studio;
			for (const [key, list] of groups) {
				const used = new Map(), verts = [], faces = [], source = [];
				const add = (v) => { // weld vertices that sit on the same spot (glTF splits them along seams)
					const p = rest[v], k = p.map((x) => Math.round(x * 1e4)).join(",");
					if (!used.has(k)) { used.set(k, verts.length); verts.push(p.slice()); source.push(v); }
					return used.get(k);
				};
				let exact = false;
				if (ex && groups.size === 1 && ex.counts && ex.counts.verts === pts.length && ex.counts.tris === tris.length && Array.isArray(ex.faces)) {
					// Written by Studio and the mesh still has its size: keep its own faces (quads and all) and its vertices as they are.
					exact = true;
					rest.forEach((p, v) => { verts.push(p.slice()); source.push(v); });
					for (const f of ex.faces) faces.push(Object.assign({}, f));
				} else list.forEach((t, ti) => { const f = t.map(add); if (new Set(f).size === 3) faces.push(triCol[ti] ? { v: f, col: triCol[ti] } : { v: f }); });
				if (!faces.length) continue;
				const o = { id: nextId++, name: label, verts, faces, mat: { roughness: 0.7, metallic: 0 }, solid: true, smooth: 30 };
				if (exact && ex.props) Object.assign(o, JSON.parse(JSON.stringify(ex.props)));
				objects.push(o);
				if (key >= 0 && boneOfNode.get(key)) bind[o.id] = boneOfNode.get(key).id;
				if (!skin && bind[o.id]) rigid[o.id] = true; // follows its bone as one piece, as it did in the file
				if (skin && bind[o.id]) {
					const v = {};
					source.forEach((src, i) => {
						const row = {};
						weights[src].forEach((w, k) => { const b = w > 0 && boneOfNode.get(joints[src][k]); if (b) row[b.id] = (row[b.id] || 0) + Math.round(w * 1000) / 1000; });
						if (Object.keys(row).length) v[i] = row;
					});
					if (Object.keys(v).length) paint[o.id] = { n: verts.length, rev: 1, v };
				}
			}
		});
		if (!objects.length) throw new Error("This file has no triangle meshes to import.");

		// clips
		const clips = [];
		if (bones.length) (gl.animations || []).forEach((an, ai) => {
			// Every channel that moves a node (bones, and the nodes above them: an animated armature object carries its bones along).
			const chans = (an.channels || []).filter((c) => c.target && nodes[c.target.node] && an.samplers && an.samplers[c.sampler] && ["translation", "rotation", "scale"].includes(c.target.path));
			if (!chans.some((c) => c.target.path !== "scale")) return;
			const samp = an.samplers.map((s) => ({ t: readAccessor(gl, bufs, s.input).data, v: readAccessor(gl, bufs, s.output), mode: s.interpolation || "LINEAR" }));
			let start = Infinity, end = 0;
			for (const c of chans) { const s = samp[c.sampler]; if (s.t.length) { start = Math.min(start, s.t[0]); end = Math.max(end, s.t[s.t.length - 1]); } }
			if (!(start < Infinity)) return;
			const own = an.extras && an.extras.studioClip; // written by Studio: its own fps and frame count come back as they were
			if (own) start = 0; // a clip that starts later than 0 (an exporter's start frame) is played from its first key
			const dur = Math.max(0, end - start);
			let fps = own && own.fps > 0 ? own.fps : 12, frames = own && own.frames > 0 ? own.frames : Math.round(dur * fps) + 1;
			if (frames > 64) { frames = 64; fps = Math.round(Math.max(1, 63 / dur) * 100) / 100; }
			frames = Math.max(1, frames);
			const sample = (s, time, n) => {
				const t = s.t, vals = (k) => { const at = (s.mode === "CUBICSPLINE" ? k * 3 + 1 : k) * n; return s.v.data.slice(at, at + n); };
				if (time <= t[0]) return vals(0);
				if (time >= t[t.length - 1]) return vals(t.length - 1);
				let k = 0; while (t[k + 1] < time) k++;
				const a = vals(k), b = vals(k + 1), u = (time - t[k]) / (t[k + 1] - t[k] || 1);
				if (s.mode === "STEP") return a;
				return n === 4 ? slerp(a, b, u) : a.map((v, i) => v + (b[i] - v) * u);
			};
			// Each frame: the nodes' world matrices with the channels applied, each bone's deform (posed world times the inverse of its
			// bind pose), and that deform relative to its parent bone's, which is a turn about the bone's head and a move, as Studio keys it.
			const byNode = new Map();
			for (const c of chans) (byNode.get(c.target.node) || byNode.set(c.target.node, {}).get(c.target.node))[c.target.path] = samp[c.sampler];
			const invBind = new Map(jointOrder.map((i) => [i, mat4Inv(bindWorld.get(i))]));
			const keysOf = new Map(jointOrder.map((i) => [i, []])), prevEuler = new Map();
			for (let f = 0; f < frames; f++) {
				const time = start + f / fps, posed = new Array(nodes.length);
				const posedOf = (i) => {
					if (posed[i]) return posed[i];
					const ch = byNode.get(i), [t0, q0, s0] = local[i];
					const m = ch ? mat4FromTRS(ch.translation ? sample(ch.translation, time, 3) : t0, ch.rotation ? sample(ch.rotation, time, 4) : q0, ch.scale ? sample(ch.scale, time, 3) : s0) : mat4FromTRS(t0, q0, s0);
					return (posed[i] = parent[i] >= 0 ? mat4Mul(posedOf(parent[i]), m) : m);
				};
				const deform = new Map(jointOrder.map((i) => [i, mat4Mul(sceneToMesh.has(i) ? mat4Mul(sceneToMesh.get(i), posedOf(i)) : posedOf(i), invBind.get(i))]));
				for (const i of jointOrder) {
					const par = nearestJoint(i), L = par >= 0 ? mat4Mul(mat4Inv(deform.get(par)), deform.get(i)) : deform.get(i);
					const bone = boneOfNode.get(i), hG = mat4Apply(bindWorld.get(i), [0, 0, 0]);
					const rot = Rig.nearEuler(toSRot(mat4Rot(L)), prevEuler.get(i) || [0, 0, 0]);
					prevEuler.set(i, rot);
					const pos = toS(mat4Apply(L, hG)).map((v, k) => v * scale - bone.head[k]);
					keysOf.get(i).push({ f, rot: rot.map((v) => Math.round(v * 1000) / 1000), pos: pos.map((v) => Math.round(v * 1000) / 1000) });
				}
			}
			const tracks = {};
			for (const i of jointOrder) {
				const bone = boneOfNode.get(i), keys = keysOf.get(i);
				const pruned = prune(keys);
				if (pruned.length === 1 && pruned[0].rot.every((v) => Math.abs(v) < 0.01) && pruned[0].pos.every((v) => Math.abs(v) < 0.01)) continue;
				tracks[bone.id] = pruned;
			}
			if (Object.keys(tracks).length) clips.push({ id: "c" + (clips.length + 1), name: an.name || "Clip " + (ai + 1), fps: Math.round(fps * 100) / 100, frames, tracks });
		});
		return { objects, rig: bones.length || clips.length ? { bones, bind, paint, rigid, clips } : null };
	};

	// Drop keys that Studio's own blend of their neighbours already gives (every frame is sampled, most are redundant).
	function prune(keys) {
		const out = keys.slice();
		const closePos = (a, b) => a.every((v, i) => Math.abs(v - b[i]) < 0.05);
		const closeRot = (a, b) => { const p = Rig.eulerToMat(a), q = Rig.eulerToMat(b); return p.every((row, i) => row.every((v, j) => Math.abs(v - q[i][j]) < 1e-3)); };
		for (let i = out.length - 2; i >= 1; i--) {
			const a = out[i - 1], k = out[i], b = out[i + 1], blend = Rig.localPose({ tracks: { x: [a, b] } }, "x", k.f);
			if (closeRot(k.rot, blend.rot) && closePos(k.pos, blend.pos)) out.splice(i, 1);
		}
		if (out.length === 2 && closeRot(out[0].rot, out[1].rot) && closePos(out[0].pos, out[1].pos)) out.pop();
		return out;
	}

	G.looksLikeGltf = (name) => /\.(glb|gltf)$/i.test(name);
})();
