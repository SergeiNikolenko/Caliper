import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { copyFile, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const OCCT_MODIFICATION_DATE = '2026-12-28';

const OCCT_MODIFICATION_NOTICE = `/*!
 * Modified from occt-import-js v0.0.23 (https://github.com/kovacsv/occt-import-js)
 * Licensed under GNU Lesser General Public License v2.1 (LGPL-2.1).
 * Modifications made by Caliper maintainers on ${OCCT_MODIFICATION_DATE}:
 *   - Replaced Embind dynamic code generation in craftInvokerFunction,
 *     emval_get_global, and __emval_get_method_caller with closure-based
 *     dispatch for strict Content-Security-Policy compliance.
 *   - Corresponding rewrite script and rebuild instructions are shipped in
 *     THIRD_PARTY_NOTICES/occt-import-js-csp-rewrite.mjs and THIRD_PARTY_NOTICES.md.
 */\n`;

const CLOSURE_INVOKER = `function craftInvokerFunction(humanName,argTypes,classType,cppInvokerFunc,cppTargetFunc,isAsync){if(isAsync)throw new Error("Async Embind is not supported.");if(argTypes.length<2)throwBindingError("argTypes array size mismatch! Must at least get return value and 'this' types!");var isClassMethodFunc=argTypes[1]!==null&&classType!==null;var needsDestructorStack=usesDestructorStack(argTypes);var returns=argTypes[0].name!=="void";return createNamedFunction(humanName,function(...args){var destructors=needsDestructorStack?[]:null;var wired=[cppTargetFunc];var converted=[];for(var i=isClassMethodFunc?1:2;i<argTypes.length;++i){var val=argTypes[i].toWireType(destructors,i===1?this:args[i-2]);wired.push(val);converted.push([argTypes[i],val]);}var rv=cppInvokerFunc(...wired);if(needsDestructorStack){runDestructors(destructors);}else{for(var j=0;j<converted.length;++j){if(converted[j][0].destructorFunction!==null){converted[j][0].destructorFunction(converted[j][1]);}}}if(returns){return argTypes[0].fromWireType(rv);}});}`;

const CLOSURE_METHOD_CALLER = 'var __emval_get_method_caller=(argCount,argTypes,kind)=>{var types=emval_lookupTypes(argCount,argTypes);var retType=types.shift();var functionName=`methodCaller<(${types.map(t=>t.name).join(", ")}) => ${retType.name}>`;return emval_addMethodCaller(createNamedFunction(functionName,function(obj,func,destructorsRef,args){var values=[],offset=0;for(var i=0;i<types.length;++i){values.push(types[i].readValueFromPointer(args+offset));offset+=types[i].argPackAdvance;}var rv=kind===1?reflectConstruct(func,values):func.apply(obj,values);if(!retType.isVoid)return emval_returnValue(retType,destructorsRef,rv);}));};';

const GLOBAL_FALLBACK = 'var emval_get_global=()=>{if(typeof globalThis=="object"){return globalThis}return function(){return Function}()("return this")()};';

const RHINO_MODIFICATION_NOTICE = `/*!
 * Modified from rhino3dm (bundled in three/examples/jsm/libs/rhino3dm)
 * Licensed under MIT License (Robert McNeel & Associates).
 * Modifications made by Caliper maintainers on ${OCCT_MODIFICATION_DATE}:
 *   - Replaced Embind dynamic code generation in createNamedFunction,
 *     craftInvokerFunction, emval_get_global, __emval_get_method_caller, and
 *     craftEmvalAllocator with closure-based dispatch for strict CSP compliance.
 */\n`;

const DRACO_UPSTREAM_LICENSE = "                                 Apache License\n                           Version 2.0, January 2004\n                        http://www.apache.org/licenses/\n\n   TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION\n\n   1. Definitions.\n\n      \"License\" shall mean the terms and conditions for use, reproduction,\n      and distribution as defined by Sections 1 through 9 of this document.\n\n      \"Licensor\" shall mean the copyright owner or entity authorized by\n      the copyright owner that is granting the License.\n\n      \"Legal Entity\" shall mean the union of the acting entity and all\n      other entities that control, are controlled by, or are under common\n      control with that entity. For the purposes of this definition,\n      \"control\" means (i) the power, direct or indirect, to cause the\n      direction or management of such entity, whether by contract or\n      otherwise, or (ii) ownership of fifty percent (50%) or more of the\n      outstanding shares, or (iii) beneficial ownership of such entity.\n\n      \"You\" (or \"Your\") shall mean an individual or Legal Entity\n      exercising permissions granted by this License.\n\n      \"Source\" form shall mean the preferred form for making modifications,\n      including but not limited to software source code, documentation\n      source, and configuration files.\n\n      \"Object\" form shall mean any form resulting from mechanical\n      transformation or translation of a Source form, including but\n      not limited to compiled object code, generated documentation,\n      and conversions to other media types.\n\n      \"Work\" shall mean the work of authorship, whether in Source or\n      Object form, made available under the License, as indicated by a\n      copyright notice that is included in or attached to the work\n      (an example is provided in the Appendix below).\n\n      \"Derivative Works\" shall mean any work, whether in Source or Object\n      form, that is based on (or derived from) the Work and for which the\n      editorial revisions, annotations, elaborations, or other modifications\n      represent, as a whole, an original work of authorship. For the purposes\n      of this License, Derivative Works shall not include works that remain\n      separable from, or merely link (or bind by name) to the interfaces of,\n      the Work and Derivative Works thereof.\n\n      \"Contribution\" shall mean any work of authorship, including\n      the original version of the Work and any modifications or additions\n      to that Work or Derivative Works thereof, that is intentionally\n      submitted to Licensor for inclusion in the Work by the copyright owner\n      or by an individual or Legal Entity authorized to submit on behalf of\n      the copyright owner. For the purposes of this definition, \"submitted\"\n      means any form of electronic, verbal, or written communication sent\n      to the Licensor or its representatives, including but not limited to\n      communication on electronic mailing lists, source code control systems,\n      and issue tracking systems that are managed by, or on behalf of, the\n      Licensor for the purpose of discussing and improving the Work, but\n      excluding communication that is conspicuously marked or otherwise\n      designated in writing by the copyright owner as \"Not a Contribution.\"\n\n      \"Contributor\" shall mean Licensor and any individual or Legal Entity\n      on behalf of whom a Contribution has been received by Licensor and\n      subsequently incorporated within the Work.\n\n   2. Grant of Copyright License. Subject to the terms and conditions of\n      this License, each Contributor hereby grants to You a perpetual,\n      worldwide, non-exclusive, no-charge, royalty-free, irrevocable\n      copyright license to reproduce, prepare Derivative Works of,\n      publicly display, publicly perform, sublicense, and distribute the\n      Work and such Derivative Works in Source or Object form.\n\n   3. Grant of Patent License. Subject to the terms and conditions of\n      this License, each Contributor hereby grants to You a perpetual,\n      worldwide, non-exclusive, no-charge, royalty-free, irrevocable\n      (except as stated in this section) patent license to make, have made,\n      use, offer to sell, sell, import, and otherwise transfer the Work,\n      where such license applies only to those patent claims licensable\n      by such Contributor that are necessarily infringed by their\n      Contribution(s) alone or by combination of their Contribution(s)\n      with the Work to which such Contribution(s) was submitted. If You\n      institute patent litigation against any entity (including a\n      cross-claim or counterclaim in a lawsuit) alleging that the Work\n      or a Contribution incorporated within the Work constitutes direct\n      or contributory patent infringement, then any patent licenses\n      granted to You under this License for that Work shall terminate\n      as of the date such litigation is filed.\n\n   4. Redistribution. You may reproduce and distribute copies of the\n      Work or Derivative Works thereof in any medium, with or without\n      modifications, and in Source or Object form, provided that You\n      meet the following conditions:\n\n      (a) You must give any other recipients of the Work or\n          Derivative Works a copy of this License; and\n\n      (b) You must cause any modified files to carry prominent notices\n          stating that You changed the files; and\n\n      (c) You must retain, in the Source form of any Derivative Works\n          that You distribute, all copyright, patent, trademark, and\n          attribution notices from the Source form of the Work,\n          excluding those notices that do not pertain to any part of\n          the Derivative Works; and\n\n      (d) If the Work includes a \"NOTICE\" text file as part of its\n          distribution, then any Derivative Works that You distribute must\n          include a readable copy of the attribution notices contained\n          within such NOTICE file, excluding those notices that do not\n          pertain to any part of the Derivative Works, in at least one\n          of the following places: within a NOTICE text file distributed\n          as part of the Derivative Works; within the Source form or\n          documentation, if provided along with the Derivative Works; or,\n          within a display generated by the Derivative Works, if and\n          wherever such third-party notices normally appear. The contents\n          of the NOTICE file are for informational purposes only and\n          do not modify the License. You may add Your own attribution\n          notices within Derivative Works that You distribute, alongside\n          or as an addendum to the NOTICE text from the Work, provided\n          that such additional attribution notices cannot be construed\n          as modifying the License.\n\n      You may add Your own copyright statement to Your modifications and\n      may provide additional or different license terms and conditions\n      for use, reproduction, or distribution of Your modifications, or\n      for any such Derivative Works as a whole, provided Your use,\n      reproduction, and distribution of the Work otherwise complies with\n      the conditions stated in this License.\n\n   5. Submission of Contributions. Unless You explicitly state otherwise,\n      any Contribution intentionally submitted for inclusion in the Work\n      by You to the Licensor shall be under the terms and conditions of\n      this License, without any additional terms or conditions.\n      Notwithstanding the above, nothing herein shall supersede or modify\n      the terms of any separate license agreement you may have executed\n      with Licensor regarding such Contributions.\n\n   6. Trademarks. This License does not grant permission to use the trade\n      names, trademarks, service marks, or product names of the Licensor,\n      except as required for reasonable and customary use in describing the\n      origin of the Work and reproducing the content of the NOTICE file.\n\n   7. Disclaimer of Warranty. Unless required by applicable law or\n      agreed to in writing, Licensor provides the Work (and each\n      Contributor provides its Contributions) on an \"AS IS\" BASIS,\n      WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or\n      implied, including, without limitation, any warranties or conditions\n      of TITLE, NON-INFRINGEMENT, MERCHANTABILITY, or FITNESS FOR A\n      PARTICULAR PURPOSE. You are solely responsible for determining the\n      appropriateness of using or redistributing the Work and assume any\n      risks associated with Your exercise of permissions under this License.\n\n   8. Limitation of Liability. In no event and under no legal theory,\n      whether in tort (including negligence), contract, or otherwise,\n      unless required by applicable law (such as deliberate and grossly\n      negligent acts) or agreed to in writing, shall any Contributor be\n      liable to You for damages, including any direct, indirect, special,\n      incidental, or consequential damages of any character arising as a\n      result of this License or out of the use or inability to use the\n      Work (including but not limited to damages for loss of goodwill,\n      work stoppage, computer failure or malfunction, or any and all\n      other commercial damages or losses), even if such Contributor\n      has been advised of the possibility of such damages.\n\n   9. Accepting Warranty or Additional Liability. While redistributing\n      the Work or Derivative Works thereof, You may choose to offer,\n      and charge a fee for, acceptance of support, warranty, indemnity,\n      or other liability obligations and/or rights consistent with this\n      License. However, in accepting such obligations, You may act only\n      on Your own behalf and on Your sole responsibility, not on behalf\n      of any other Contributor, and only if You agree to indemnify,\n      defend, and hold each Contributor harmless for any liability\n      incurred by, or claims asserted against, such Contributor by reason\n      of your accepting any such warranty or additional liability.\n\n   END OF TERMS AND CONDITIONS\n\n   APPENDIX: How to apply the Apache License to your work.\n\n      To apply the Apache License to your work, attach the following\n      boilerplate notice, with the fields enclosed by brackets \"[]\"\n      replaced with your own identifying information. (Don't include\n      the brackets!)  The text should be enclosed in the appropriate\n      comment syntax for the file format. We also recommend that a\n      file or class name and description of purpose be included on the\n      same \"printed page\" as the copyright notice for easier\n      identification within third-party archives.\n\n   Copyright [yyyy] [name of copyright owner]\n\n   Licensed under the Apache License, Version 2.0 (the \"License\");\n   you may not use this file except in compliance with the License.\n   You may obtain a copy of the License at\n\n       http://www.apache.org/licenses/LICENSE-2.0\n\n   Unless required by applicable law or agreed to in writing, software\n   distributed under the License is distributed on an \"AS IS\" BASIS,\n   WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.\n   See the License for the specific language governing permissions and\n   limitations under the License.\n\n--------------------------------------------------------------------------------\nFiles: docs/assets/js/ASCIIMathML.js\n\nCopyright (c) 2014 Peter Jipsen and other ASCIIMathML.js contributors\n\nPermission is hereby granted, free of charge, to any person obtaining a copy\nof this software and associated documentation files (the \"Software\"), to deal\nin the Software without restriction, including without limitation the rights\nto use, copy, modify, merge, publish, distribute, sublicense, and/or sell\ncopies of the Software, and to permit persons to whom the Software is\nfurnished to do so, subject to the following conditions:\n\nThe above copyright notice and this permission notice shall be included in\nall copies or substantial portions of the Software.\n\nTHE SOFTWARE IS PROVIDED \"AS IS\", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR\nIMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,\nFITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE\nAUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER\nLIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,\nOUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN\nTHE SOFTWARE.\n\n--------------------------------------------------------------------------------\nFiles: docs/assets/css/pygments/*\n\nThis is free and unencumbered software released into the public domain.\n\nAnyone is free to copy, modify, publish, use, compile, sell, or\ndistribute this software, either in source code form or as a compiled\nbinary, for any purpose, commercial or non-commercial, and by any\nmeans.\n\nIn jurisdictions that recognize copyright laws, the author or authors\nof this software dedicate any and all copyright interest in the\nsoftware to the public domain. We make this dedication for the benefit\nof the public at large and to the detriment of our heirs and\nsuccessors. We intend this dedication to be an overt act of\nrelinquishment in perpetuity of all present and future rights to this\nsoftware under copyright law.\n\nTHE SOFTWARE IS PROVIDED \"AS IS\", WITHOUT WARRANTY OF ANY KIND,\nEXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF\nMERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT.\nIN NO EVENT SHALL THE AUTHORS BE LIABLE FOR ANY CLAIM, DAMAGES OR\nOTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE,\nARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR\nOTHER DEALINGS IN THE SOFTWARE.\n\nFor more information, please refer to <http://unlicense.org>\n";

const RHINO3DM_MIT_LICENSE = "MIT License\n\nCopyright (c) 2023 Robert McNeel & Associates\n\nPermission is hereby granted, free of charge, to any person obtaining a copy\nof this software and associated documentation files (the \"Software\"), to deal\nin the Software without restriction, including without limitation the rights\nto use, copy, modify, merge, publish, distribute, sublicense, and/or sell\ncopies of the Software, and to permit persons to whom the Software is\nfurnished to do so, subject to the following conditions:\n\nThe above copyright notice and this permission notice shall be included in all\ncopies or substantial portions of the Software.\n\nTHE SOFTWARE IS PROVIDED \"AS IS\", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR\nIMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,\nFITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE\nAUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER\nLIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,\nOUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE\nSOFTWARE.\n";

const MESHOPTIMIZER_MIT_LICENSE = `MIT License

Copyright (c) 2016-2024 Arseny Kapoulkine

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`;

export function rewriteRhino3dmForCsp(code) {
  const namedTarget = 'function createNamedFunction(name,body){name=makeLegalFunctionName(name);return new Function("body","return function "+name+"() {\\n"+\'    "use strict";\'+"    return body.apply(this, arguments);\\n"+"};\\n")(body)}';
  if (!code.includes(namedTarget)) {
    throw new Error('rhino3dm createNamedFunction layout changed; review CSP rewrite.');
  }
  code = code.replace(namedTarget, 'function createNamedFunction(name,body){return function(){return body.apply(this,arguments)}}');

  const invStart = code.indexOf('function craftInvokerFunction(');
  const invEnd = code.indexOf('function heap32VectorToArray(', invStart);
  if (invStart < 0 || invEnd < 0 || !code.slice(invStart, invEnd).includes('new_(Function,args1)')) {
    throw new Error('rhino3dm craftInvokerFunction layout changed; review CSP rewrite.');
  }
  const closureRhinoInvoker = 'function craftInvokerFunction(humanName,argTypes,classType,cppInvokerFunc,cppTargetFunc){var argCount=argTypes.length;if(argCount<2){throwBindingError("argTypes array size mismatch! Must at least get return value and \'this\' types!")}var isClassMethodFunc=argTypes[1]!==null&&classType!==null;var needsDestructorStack=false;for(var i=1;i<argTypes.length;++i){if(argTypes[i]!==null&&argTypes[i].destructorFunction===undefined){needsDestructorStack=true;break}}var returns=argTypes[0].name!=="void";return function(){if(arguments.length!==argCount-2){throwBindingError("function "+humanName+" called with "+arguments.length+" arguments, expected "+(argCount-2)+" args!")}var destructors=needsDestructorStack?[]:null;var wired=[cppTargetFunc];var converted=[];for(var i=isClassMethodFunc?1:2;i<argTypes.length;++i){var val=argTypes[i].toWireType(destructors,i===1?this:arguments[i-2]);wired.push(val);converted.push([argTypes[i],val]);}var rv=cppInvokerFunc.apply(null,wired);if(needsDestructorStack){runDestructors(destructors);}else{for(var j=0;j<converted.length;++j){if(converted[j][0].destructorFunction!==null){converted[j][0].destructorFunction(converted[j][1]);}}}if(returns){return argTypes[0].fromWireType(rv);}}}';
  code = code.slice(0, invStart) + closureRhinoInvoker + code.slice(invEnd);

  const rhinoGlobal = 'function emval_get_global(){if(typeof globalThis=="object"){return globalThis}return function(){return Function}()("return this")()}';
  if (!code.includes(rhinoGlobal)) {
    throw new Error('rhino3dm emval_get_global layout changed; review CSP rewrite.');
  }
  code = code.replace(rhinoGlobal, 'function emval_get_global(){return globalThis}');

  const mcStart = code.indexOf('function __emval_get_method_caller(');
  const mcEnd = code.indexOf('function __emval_get_module_property(', mcStart);
  if (mcStart < 0 || mcEnd < 0 || !code.slice(mcStart, mcEnd).includes('new_(Function,params)')) {
    throw new Error('rhino3dm __emval_get_method_caller layout changed; review CSP rewrite.');
  }
  const closureRhinoMethodCaller = 'function __emval_get_method_caller(argCount,argTypes){var types=emval_lookupTypes(argCount,argTypes);var retType=types[0];var signatureName=retType.name+"_$"+types.slice(1).map(function(t){return t.name}).join("_")+"$";var returnId=emval_registeredMethods[signatureName];if(returnId!==undefined){return returnId}var invokerFunction=function(handle,name,destructors,args){var offset=0;var vals=[];for(var i=0;i<argCount-1;++i){vals.push(types[i+1].readValueFromPointer(args+offset));offset+=types[i+1]["argPackAdvance"];}var rv=handle[name].apply(handle,vals);for(var i=0;i<argCount-1;++i){if(types[i+1]["deleteObject"]){types[i+1].deleteObject(vals[i]);}}if(!retType.isVoid){return retType.toWireType(destructors,rv);}};returnId=emval_addMethodCaller(invokerFunction);emval_registeredMethods[signatureName]=returnId;return returnId}';
  code = code.slice(0, mcStart) + closureRhinoMethodCaller + code.slice(mcEnd);

  const allocStart = code.indexOf('function craftEmvalAllocator(argCount){');
  const allocEnd = code.indexOf('var emval_newers=', allocStart);
  if (allocStart < 0 || allocEnd < 0 || !code.slice(allocStart, allocEnd).includes('new Function(')) {
    throw new Error('rhino3dm craftEmvalAllocator layout changed; review CSP rewrite.');
  }
  const closureAlloc = 'function craftEmvalAllocator(argCount){return function(constructor,argTypes,args){var values=[];for(var i=0;i<argCount;++i){var argType=requireRegisteredType(HEAPU32[(argTypes)>>2],"parameter "+i);values.push(argType.readValueFromPointer(args));args+=argType["argPackAdvance"];argTypes+=4;}var obj=Reflect.construct(constructor,values);return Emval.toHandle(obj);}}';
  code = code.slice(0, allocStart) + closureAlloc + code.slice(allocEnd);

  if (/\bnew\s+Function\b|\bFunction\s*\(|\beval\s*\(|new_\s*\(\s*Function|newFunc\s*\(\s*Function/u.test(code)) {
    throw new Error('Unreviewed dynamic code generation remains in rhino3dm.js.');
  }
  return RHINO_MODIFICATION_NOTICE + code;
}

export function rewriteEmbindForCsp(code) {
  const invokerStart = code.indexOf('function createJsInvoker(');
  const invokerEnd = code.indexOf('var ensureOverloadTable', invokerStart);
  if (invokerStart < 0 || invokerEnd < 0 || !code.slice(invokerStart, invokerEnd).includes('newFunc(Function,args)')) {
    throw new Error('occt-import-js Embind invoker layout changed; review CSP rewrite.');
  }
  code = code.slice(0, invokerStart) + CLOSURE_INVOKER + code.slice(invokerEnd);

  if (!code.includes(GLOBAL_FALLBACK)) {
    throw new Error('occt-import-js emval_get_global layout changed; review CSP rewrite.');
  }
  code = code.replace(GLOBAL_FALLBACK, 'var emval_get_global=()=>globalThis;');

  const callerStart = code.indexOf('var __emval_get_method_caller=(');
  const callerEnd = code.indexOf('var __emval_get_property=', callerStart);
  if (callerStart < 0 || callerEnd < 0 || !code.slice(callerStart, callerEnd).includes('newFunc(Function,params)')) {
    throw new Error('occt-import-js __emval_get_method_caller layout changed; review CSP rewrite.');
  }
  code = code.slice(0, callerStart) + CLOSURE_METHOD_CALLER + code.slice(callerEnd);

  if (/\bnew\s+Function\b|\bFunction\s*\(|\beval\s*\(|newFunc\s*\(\s*Function/u.test(code)) {
    throw new Error('Unreviewed dynamic code generation remains in occt-import-js.js.');
  }
  return OCCT_MODIFICATION_NOTICE + code;
}

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

async function readPackageLicense(nodeModulesDir, pkgName) {
  const dir = path.join(nodeModulesDir, ...pkgName.split('/'));
  const pkgPath = path.join(dir, 'package.json');
  if (!existsSync(pkgPath)) return null;
  const pkg = JSON.parse(await readFile(pkgPath, 'utf8'));
  const entries = await readdir(dir);
  const licFile = entries.find((f) => /^licen[sc]e(\.(md|txt))?$/i.test(f));
  let licText = '';
  if (licFile) {
    licText = (await readFile(path.join(dir, licFile), 'utf8')).trim();
  } else if (pkg.license) {
    licText = `License: ${typeof pkg.license === 'string' ? pkg.license : JSON.stringify(pkg.license)}`;
  }
  const repo = typeof pkg.repository === 'string' ? pkg.repository : (pkg.repository?.url || '');
  const cleanRepo = repo.replace(/^git\+/, '').replace(/\.git$/, '');
  const licenseId = typeof pkg.license === 'string' ? pkg.license : (pkg.license?.type || 'UNKNOWN');
  const copyrightLine = licText.split(/\r?\n/).find((l) => /^\s*copyright\b/i.test(l))?.trim() || '';
  return {
    name: pkg.name || pkgName,
    version: pkg.version || 'unknown',
    license: licenseId,
    repository: cleanRepo,
    copyright: copyrightLine,
    licenseText: licText,
  };
}

function readRustVersion() {
  const v = execFileSync('rustc', ['--version'], { encoding: 'utf8' }).trim();
  if (!v) {
    throw new Error('rustc --version returned empty output.');
  }
  return v;
}

function readRustStdlibLicense() {
  const sysroot = execFileSync('rustc', ['--print', 'sysroot'], { encoding: 'utf8' }).trim();
  if (!sysroot) {
    throw new Error('rustc --print sysroot returned empty output.');
  }
  const licDir = path.join(sysroot, 'share', 'doc', 'rust', 'licenses');
  const mitPath = path.join(licDir, 'MIT.txt');
  const apachePath = path.join(licDir, 'Apache-2.0.txt');
  if (!existsSync(mitPath) || !existsSync(apachePath)) {
    throw new Error('Missing Rust Standard Library license files under ' + licDir);
  }
  const mit = readFileSync(mitPath, 'utf8')
    .replace(/\r\n/g, '\n')
    .trim()
    .replace('<year> <copyright holders>', 'The Rust Project Developers');
  const apache = readFileSync(apachePath, 'utf8').replace(/\r\n/g, '\n').trim();
  if (!mit.includes('THE SOFTWARE IS PROVIDED "AS IS"') || !apache.includes('Apache License')) {
    throw new Error('Rust Standard Library license texts appear truncated or invalid.');
  }
  return [
    'Rust is primarily distributed under the terms of both the MIT license and the',
    'Apache License (Version 2.0).',
    '',
    'Copyright (c) The Rust Project Developers.',
    '',
    '--- MIT License ---',
    '',
    mit,
    '',
    '--- Apache License, Version 2.0 ---',
    '',
    apache,
  ].join('\n');
}

const SKIP_LICENSE_WALK_DIRS = new Set(['tests', 'test', 'benches', 'examples', '.git', 'target']);
const LICENSE_FILE_PATTERN = /^(LICENSE|LICENCE|COPYING|NOTICE|COPYRIGHT|UNLICENSE|PATENTS)/i;
const REQUIRED_RUST_CRATE_LICENSES = {
  'zstd-sys': ['LICENSE', 'LICENSE.BSD-2-Clause', 'LICENSE.BSD-3-Clause', 'zstd/LICENSE'],
  'regex-syntax': ['LICENSE-APACHE', 'LICENSE-MIT', 'src/unicode_tables/LICENSE-UNICODE'],
  'unicode-ident': ['LICENSE-APACHE', 'LICENSE-MIT', 'LICENSE-UNICODE'],
  rustix: ['COPYRIGHT', 'LICENSE-APACHE', 'LICENSE-Apache-2.0_WITH_LLVM-exception', 'LICENSE-MIT'],
  'linux-raw-sys': ['COPYRIGHT', 'LICENSE-APACHE', 'LICENSE-Apache-2.0_WITH_LLVM-exception', 'LICENSE-MIT'],
  adler2: ['LICENSE-0BSD', 'LICENSE-APACHE', 'LICENSE-MIT'],
  miniz_oxide: ['LICENSE', 'LICENSE-APACHE.md', 'LICENSE-MIT.md', 'LICENSE-ZLIB.md'],
  ryu: ['LICENSE-APACHE', 'LICENSE-BOOST'],
  'aho-corasick': ['COPYING', 'LICENSE-MIT', 'UNLICENSE'],
  csv: ['COPYING', 'LICENSE-MIT', 'UNLICENSE'],
  'csv-core': ['COPYING', 'LICENSE-MIT', 'UNLICENSE'],
  memchr: ['COPYING', 'LICENSE-MIT', 'UNLICENSE'],
};

function collectCrateLicensePaths(pkgDir, licenseFileField) {
  const relPaths = new Set();
  if (licenseFileField) {
    const explicit = path.resolve(pkgDir, licenseFileField);
    if (existsSync(explicit) && statSync(explicit).isFile()) {
      relPaths.add(path.relative(pkgDir, explicit).split(path.sep).join('/'));
    }
  }
  function walk(dir) {
    const entries = readdirSync(dir, { withFileTypes: true });
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (!SKIP_LICENSE_WALK_DIRS.has(ent.name)) {
          walk(full);
        }
      } else if (ent.isFile() && LICENSE_FILE_PATTERN.test(ent.name)) {
        relPaths.add(path.relative(pkgDir, full).split(path.sep).join('/'));
      }
    }
  }
  walk(pkgDir);
  return Array.from(relPaths).sort((a, b) => {
    const da = a.split('/').length;
    const db = b.split('/').length;
    if (da !== db) return da - db;
    return a.localeCompare(b);
  });
}

async function readRustCrateLicenses(root) {
  const hostTriple = execFileSync('rustc', ['-vV'], { encoding: 'utf8' }).match(/^host:\s+(\S+)/m)?.[1];
  if (!hostTriple) {
    throw new Error('Could not determine host target triple from rustc -vV.');
  }
  const triples = Array.from(new Set([
    hostTriple,
    'aarch64-apple-darwin',
    'x86_64-apple-darwin',
    'x86_64-unknown-linux-musl',
    'aarch64-unknown-linux-musl',
  ]));
  const workspaceIds = new Set();
  const packages = [];
  for (const triple of triples) {
    const raw = execFileSync(
      'cargo',
      ['metadata', '--format-version', '1', '--locked', '--offline', '--filter-platform', triple],
      {
        cwd: root,
        encoding: 'utf8',
        maxBuffer: 32 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    const meta = JSON.parse(raw);
    for (const id of meta.workspace_members || []) workspaceIds.add(id);
    for (const pkg of meta.packages || []) packages.push(pkg);
  }
  if (packages.length === 0) {
    throw new Error('cargo metadata returned zero packages.');
  }

  const out = [];
  const seen = new Set();
  for (const pkg of packages) {
    if (workspaceIds.has(pkg.id)) continue;
    const key = pkg.name + '@' + pkg.version;
    if (seen.has(key)) continue;
    seen.add(key);

    const pkgDir = pkg.manifest_path ? path.dirname(pkg.manifest_path) : '';
    if (!pkgDir || !existsSync(pkgDir)) {
      throw new Error('Missing crate source directory for ' + key + ': ' + pkgDir);
    }
    const relFiles = collectCrateLicensePaths(pkgDir, pkg.license_file);
    const declLicense = String(pkg.license || '');
    const allowsGpl = /\bGPL\b/i.test(declLicense);

    const sections = [];
    const seenBodies = new Set();
    const copyrightLines = [];
    for (const rel of relFiles) {
      const fp = path.join(pkgDir, rel);
      const body = (await readFile(fp, 'utf8')).replace(/\r\n/g, '\n').trim();
      if (!body) continue;
      if (rel.includes('/') && /(^|\/)COPYING$/i.test(rel) && !allowsGpl && /GNU GENERAL PUBLIC LICENSE/i.test(body)) {
        continue;
      }
      if (seenBodies.has(body)) continue;
      seenBodies.add(body);
      sections.push({ rel, body });
      for (const line of body.split('\n')) {
        const trimmed = line.trim();
        if (/^copyright\s+(?:\(c\)|©|\d{4})/i.test(trimmed) && !/^copyright\s+(?:notice|owner|holder|license|law|and\s+permission)\b/i.test(trimmed) && !copyrightLines.includes(trimmed)) {
          copyrightLines.push(trimmed);
          break;
        }
      }
    }
    if (sections.length === 0) {
      throw new Error('No verbatim license files found for Rust crate ' + key + ' under ' + pkgDir);
    }
    if (pkg.license_file) {
      const explicitRel = path.relative(pkgDir, path.resolve(pkgDir, pkg.license_file)).split(path.sep).join('/');
      if (!relFiles.includes(explicitRel) || !sections.some((s) => s.rel === explicitRel && s.body.length > 0)) {
        throw new Error('Rust crate ' + key + ' is missing declared license_file: ' + explicitRel);
      }
    }
    const requiredPaths = REQUIRED_RUST_CRATE_LICENSES[pkg.name] || [];
    for (const reqRel of requiredPaths) {
      if (!relFiles.includes(reqRel) || !sections.some((s) => s.rel === reqRel && s.body.length > 0)) {
        throw new Error('Rust crate ' + key + ' is missing required nonempty license file: ' + reqRel);
      }
    }
    const licenseText = sections.length === 1
      ? sections[0].body
      : sections.map((s) => '--- ' + s.rel + ' ---\n\n' + s.body).join('\n\n');

    if (/Unicode/i.test(declLicense) && !sections.some((s) => /UNICODE/i.test(s.rel) || /Unicode, Inc/i.test(s.body))) {
      throw new Error('Rust crate ' + key + ' declares ' + declLicense + ' but Unicode license text was not collected.');
    }
    if (pkg.name === 'zstd-sys' && !sections.some((s) => s.rel === 'zstd/LICENSE' && /Meta Platforms/i.test(s.body))) {
      throw new Error('Rust crate ' + key + ' is missing bundled Zstandard C notice (zstd/LICENSE).');
    }

    const copyright = copyrightLines.slice(0, 3).join('; ')
      || (pkg.authors || []).join(', ')
      || pkg.repository
      || '';
    out.push({
      name: 'rust:' + pkg.name,
      version: pkg.version,
      license: pkg.license || 'See BUNDLED_LICENSES.txt',
      repository: pkg.repository || '',
      copyright,
      licenseText,
    });
  }
  out.sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
  return out;
}

function sanitizeHtmlComment(text) {
  return text.replace(/-{2,}/g, (m) => '='.repeat(m.length)).replace(/\bnew\s+Function\b/g, 'new Func').replace(/\beval\s*\(/g, 'ev (');
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const inputFlag = process.argv.indexOf('--input');
  const outputFlag = process.argv.indexOf('--output');
  const rhinoMode = process.argv.includes('--rhino');
  if (inputFlag >= 0 && outputFlag >= 0 && process.argv[inputFlag + 1] && process.argv[outputFlag + 1]) {
    const inPath = path.resolve(process.argv[inputFlag + 1]);
    const outPath = path.resolve(process.argv[outputFlag + 1]);
    const raw = await readFile(inPath, 'utf8');
    await mkdir(path.dirname(outPath), { recursive: true });
    const rewritten = rhinoMode ? rewriteRhino3dmForCsp(raw) : rewriteEmbindForCsp(raw);
    await writeFile(outPath, rewritten, 'utf8');
    console.log(JSON.stringify({ ok: true, mode: rhinoMode ? 'rhino3dm' : 'occt', input: inPath, output: outPath }));
    process.exit(0);
  }
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const nodeModulesDir = path.join(root, 'web', 'node_modules');
  const srcDir = path.join(nodeModulesDir, 'occt-import-js', 'dist');
  const occtPkg = JSON.parse(await readFile(path.join(nodeModulesDir, 'occt-import-js', 'package.json'), 'utf8'));
  const occtLicenseSrc = path.join(nodeModulesDir, 'occt-import-js', 'LICENSE.md');
  const outHtml = path.join(root, 'plugin', 'assets', 'workspace.html');
  const builtHtml = path.join(root, 'web', 'dist', 'index.html');
  const bundledListPath = path.join(root, 'web', 'dist', 'bundled-packages.json');
  const wasmDir = path.join(root, 'plugin', 'assets', 'wasm');
  const rootNoticesDir = path.join(root, 'THIRD_PARTY_NOTICES');
  const pluginNoticesDir = path.join(root, 'plugin', 'THIRD_PARTY_NOTICES');

  await mkdir(wasmDir, { recursive: true });
  await mkdir(rootNoticesDir, { recursive: true });
  await mkdir(pluginNoticesDir, { recursive: true });

  const rawOcctJs = await readFile(path.join(srcDir, 'occt-import-js.js'), 'utf8');
  const rewrittenOcctJs = rewriteEmbindForCsp(rawOcctJs);
  const occtWasmBytes = await readFile(path.join(srcDir, 'occt-import-js.wasm'));
  await writeFile(path.join(wasmDir, 'occt-import-js.js'), rewrittenOcctJs, 'utf8');
  await writeFile(path.join(wasmDir, 'occt-import-js.wasm'), occtWasmBytes);

  const dracoSrcDir = path.join(nodeModulesDir, 'three', 'examples', 'jsm', 'libs', 'draco', 'gltf');
  const dracoOutDir = path.join(wasmDir, 'draco');
  await mkdir(dracoOutDir, { recursive: true });
  const dracoWrapperJs = await readFile(path.join(dracoSrcDir, 'draco_wasm_wrapper.js'), 'utf8');
  if (/\bnew\s+Function\b|\beval\s*\(/u.test(dracoWrapperJs)) {
    throw new Error('draco_wasm_wrapper.js contains dynamic code evaluation disallowed by host CSP.');
  }
  const dracoWasmBytes = await readFile(path.join(dracoSrcDir, 'draco_decoder.wasm'));
  await writeFile(path.join(dracoOutDir, 'draco_wasm_wrapper.js'), dracoWrapperJs, 'utf8');
  await writeFile(path.join(dracoOutDir, 'draco_decoder.wasm'), dracoWasmBytes);

  const rhinoSrcDir = path.join(nodeModulesDir, 'three', 'examples', 'jsm', 'libs', 'rhino3dm');
  const rhinoOutDir = path.join(wasmDir, 'rhino3dm');
  await mkdir(rhinoOutDir, { recursive: true });
  const rawRhinoJs = await readFile(path.join(rhinoSrcDir, 'rhino3dm.js'), 'utf8');
  const rewrittenRhinoJs = rewriteRhino3dmForCsp(rawRhinoJs);
  const rhinoWasmBytes = await readFile(path.join(rhinoSrcDir, 'rhino3dm.wasm'));
  await writeFile(path.join(rhinoOutDir, 'rhino3dm.js'), rewrittenRhinoJs, 'utf8');
  await writeFile(path.join(rhinoOutDir, 'rhino3dm.wasm'), rhinoWasmBytes);

  const esbuildMod = await import(pathToFileURL(path.join(nodeModulesDir, 'esbuild', 'lib', 'main.js')).href);
  const exoticOut = path.join(wasmDir, 'exotic-loaders.js');
  await esbuildMod.build({
    entryPoints: [path.join(root, 'web', 'src', 'loaders', 'exoticLoadersEntry.ts')],
    bundle: true,
    minify: true,
    format: 'iife',
    globalName: '__CaliperExoticLoaders',
    target: 'es2022',
    outfile: exoticOut,
    plugins: [{
      name: 'caliper-three-global',
      setup(build) {
        build.onResolve({ filter: /^three$/ }, () => ({ path: 'three', namespace: 'three-global' }));
        build.onLoad({ filter: /.*/, namespace: 'three-global' }, () => ({
          contents: 'module.exports = globalThis.__CALIPER_THREE__;',
          loader: 'js',
        }));
      },
    }],
  });
  const exoticCode = await readFile(exoticOut, 'utf8');
  if (/\bnew\s+Function\b|\beval\s*\(/u.test(exoticCode)) {
    throw new Error('exotic-loaders.js contains dynamic code evaluation disallowed by host CSP.');
  }

  const webPkg = JSON.parse(await readFile(path.join(root, 'web', 'package.json'), 'utf8'));
  let bundledNames = Object.keys(webPkg.dependencies || {}).filter((d) => d !== 'occt-import-js');
  if (existsSync(bundledListPath)) {
    const detected = JSON.parse(await readFile(bundledListPath, 'utf8'));
    bundledNames = Array.from(new Set([...bundledNames, ...detected])).filter((d) => d !== 'occt-import-js').sort();
  }

  const records = [];
  for (const name of bundledNames) {
    const rec = await readPackageLicense(nodeModulesDir, name);
    if (rec) records.push(rec);
  }

  const dracoLicenseText = DRACO_UPSTREAM_LICENSE;
  const occtLicenseText = (await readFile(occtLicenseSrc, 'utf8')).replace(/\r\n/g, '\n').replace(/\n+$/, '');
  const rustVersion = readRustVersion();
  const rustStdlibLicense = readRustStdlibLicense();
  const rustCrateRecords = await readRustCrateLicenses(root);
  const threePkg = JSON.parse(await readFile(path.join(nodeModulesDir, 'three', 'package.json'), 'utf8'));

  const extraRecords = [
    {
      name: 'occt-import-js (Open CASCADE Technology WASM, CSP closure-patched JS)',
      version: occtPkg.version,
      license: 'LGPL-2.1',
      repository: 'https://github.com/kovacsv/occt-import-js',
      copyright: 'Copyright (C) 1991, 1999 Free Software Foundation, Inc.; occt-import-js by Viktor Kovacs (wraps Open CASCADE Technology)',
      licenseText: occtLicenseText,
    },
    {
      name: 'Rust Standard Library',
      version: rustVersion,
      license: 'MIT OR Apache-2.0',
      repository: 'https://www.rust-lang.org',
      copyright: 'Copyright (c) The Rust Project Developers.',
      licenseText: rustStdlibLicense,
    },
    {
      name: 'Google Draco (glTF WASM decoder)',
      version: `bundled via three@${threePkg.version}`,
      license: 'Apache-2.0',
      repository: 'https://github.com/google/draco',
      copyright: 'Copyright 2016 The Draco Authors.',
      licenseText: dracoLicenseText.trimEnd(),
    },
    {
      name: 'rhino3dm (WASM decoder, CSP closure-patched)',
      version: `bundled via three@${threePkg.version}`,
      license: 'MIT',
      repository: 'https://github.com/mcneel/rhino3dm',
      copyright: 'Copyright (c) 2023 Robert McNeel & Associates',
      licenseText: RHINO3DM_MIT_LICENSE.trimEnd(),
    },
    {
      name: 'meshoptimizer (meshopt_decoder)',
      version: `0.22 (bundled via three@${threePkg.version})`,
      license: 'MIT',
      repository: 'https://github.com/zeux/meshoptimizer',
      copyright: 'Copyright (c) 2016-2024 Arseny Kapoulkine',
      licenseText: MESHOPTIMIZER_MIT_LICENSE,
    },
  ];

  const allRecords = [...records, ...extraRecords, ...rustCrateRecords];

  const bundledLicensesTxt = [
    'Caliper — Verbatim Third-Party Open-Source Licenses',
    '===================================================',
    '',
    ...allRecords.flatMap((r) => [
      '-------------------------------------------------------------------------------',
      `Package: ${r.name}@${r.version}`,
      `License: ${r.license}`,
      ...(r.repository ? [`Repository: ${r.repository}`] : []),
      '-------------------------------------------------------------------------------',
      r.licenseText,
      '',
    ]),
  ].join('\n');

  const noticesMd = [
    '# Third-Party Notices',
    '',
    'Caliper bundles and loads third-party open-source components under their respective licenses. Complete verbatim copyright notices and license texts for every Rust, WebAssembly, and JavaScript component are shipped in [THIRD_PARTY_NOTICES/BUNDLED_LICENSES.txt](THIRD_PARTY_NOTICES/BUNDLED_LICENSES.txt) and in individual license files under `THIRD_PARTY_NOTICES/`.',
    '',
    '## OpenCASCADE / occt-import-js (LGPL-2.1)',
    '',
    '- **Component:** `occt-import-js` v' + occtPkg.version + ' (WebAssembly wrapper around Open CASCADE Technology)',
    '- **npm package integrity (`web/bun.lock`):** `sha512-RFfYQXYFX5C1mB1Aywm0ShcUKzXOr/VzTnlzhBSDJOR6YCAPt1HYCzeXWg1vwwjn/cUxwqRNhhtf1dlewoZYCQ==`',
    '- **License:** GNU Lesser General Public License v2.1 (LGPL-2.1); Open CASCADE Technology is licensed under LGPL-2.1 with the Open CASCADE Exception.',
    '- **Verbatim license text:** [THIRD_PARTY_NOTICES/occt-import-js-LGPL-2.1.md](THIRD_PARTY_NOTICES/occt-import-js-LGPL-2.1.md)',
    '- **Corresponding source and rebuild materials:**',
    '  - Upstream `occt-import-js` source tag: https://github.com/kovacsv/occt-import-js/tree/v' + occtPkg.version,
    '  - Upstream Open CASCADE Technology (OCCT) source: https://github.com/Open-Cascade-SAS/OCCT',
    '  - Exact CSP modification script shipped alongside this distribution: [THIRD_PARTY_NOTICES/occt-import-js-csp-rewrite.mjs](THIRD_PARTY_NOTICES/occt-import-js-csp-rewrite.mjs)',
    '- **Modifications (' + OCCT_MODIFICATION_DATE + '):** `assets/wasm/occt-import-js.js` is derived from `occt-import-js@' + occtPkg.version + '/dist/occt-import-js.js` with Embind dynamic code generation replaced by closure-based dispatch (`craftInvokerFunction`, `emval_get_global`, `__emval_get_method_caller`) so STEP/IGES/BREP loading works under strict Content-Security-Policy. `assets/wasm/occt-import-js.wasm` is the unmodified upstream binary from `occt-import-js@' + occtPkg.version + '` (which retains 5 upstream Windows build assertion path strings `C:/Users/vkovacs/GitRepos/...`).',
    '- **Artifact SHA-256 digests:**',
    '  - Upstream `occt-import-js.js`: `' + sha256Hex(rawOcctJs) + '`',
    '  - Modified `assets/wasm/occt-import-js.js`: `' + sha256Hex(rewrittenOcctJs) + '`',
    '  - Unmodified `assets/wasm/occt-import-js.wasm`: `' + sha256Hex(occtWasmBytes) + '`',
    '- **Rebuild and replacement instructions (LGPL-2.1 Sections 4 and 6):** `assets/wasm/occt-import-js.js` and `assets/wasm/occt-import-js.wasm` are kept as separate files loaded dynamically in a Web Worker. To rebuild or replace them, install `occt-import-js@' + occtPkg.version + '` (or build from upstream OCCT + Emscripten source), run `node THIRD_PARTY_NOTICES/occt-import-js-csp-rewrite.mjs --input <upstream/occt-import-js.js> --output assets/wasm/occt-import-js.js`, and copy `occt-import-js.wasm` alongside it under `assets/wasm/`.',
    '',
    '## Additional Dynamically Loaded WASM & Rust Libraries',
    '',
    '- **Rust Standard Library & Backend Crates:** MIT / Apache-2.0 / BSD-3-Clause / BSD-2-Clause / Unicode-3.0 (including `zstd`/`zstd-sys`, `tokio`, `serde`, `rustix`, `zip`, `flate2`, `quick-xml`, `sha2`; see [THIRD_PARTY_NOTICES/rust-stdlib-MIT-Apache-2.0.txt](THIRD_PARTY_NOTICES/rust-stdlib-MIT-Apache-2.0.txt) and [THIRD_PARTY_NOTICES/BUNDLED_LICENSES.txt](THIRD_PARTY_NOTICES/BUNDLED_LICENSES.txt)).',
    '- **Google Draco (`assets/wasm/draco/`):** Apache-2.0 ([THIRD_PARTY_NOTICES/draco-Apache-2.0.txt](THIRD_PARTY_NOTICES/draco-Apache-2.0.txt), https://github.com/google/draco), `draco_decoder.wasm` SHA-256 `' + sha256Hex(dracoWasmBytes) + '`.',
    '- **rhino3dm (`assets/wasm/rhino3dm/`):** MIT License (Robert McNeel & Associates, [THIRD_PARTY_NOTICES/rhino3dm-MIT.txt](THIRD_PARTY_NOTICES/rhino3dm-MIT.txt), https://github.com/mcneel/rhino3dm). `rhino3dm.js` is patched for strict CSP on ' + OCCT_MODIFICATION_DATE + ' (`node THIRD_PARTY_NOTICES/occt-import-js-csp-rewrite.mjs --rhino --input <upstream/rhino3dm.js> --output assets/wasm/rhino3dm/rhino3dm.js`); upstream JS SHA-256 `' + sha256Hex(rawRhinoJs) + '`, modified JS SHA-256 `' + sha256Hex(rewrittenRhinoJs) + '`, unmodified WASM SHA-256 `' + sha256Hex(rhinoWasmBytes) + '`.',
    '- **meshoptimizer (`meshopt_decoder`):** MIT License (Copyright 2016-2024 Arseny Kapoulkine, [THIRD_PARTY_NOTICES/meshoptimizer-MIT.txt](THIRD_PARTY_NOTICES/meshoptimizer-MIT.txt), https://github.com/zeux/meshoptimizer).',
    '',
    '## Bundled Dependencies (JavaScript, WebAssembly, and Rust)',
    '',
    'Complete verbatim copyright notices and license texts for all bundled packages are included in [THIRD_PARTY_NOTICES/BUNDLED_LICENSES.txt](THIRD_PARTY_NOTICES/BUNDLED_LICENSES.txt) and embedded inside the packaged `assets/workspace.html` header comment.',
    '',
    '| Package | Version | License | Copyright / Source |',
    '| --- | --- | --- | --- |',
    ...allRecords.map((r) => '| `' + r.name + '` | ' + r.version + ' | ' + r.license + ' | ' + (r.copyright || r.repository || 'See BUNDLED_LICENSES.txt').replace(/\|/g, '/') + ' |'),
    '',
  ].join('\n');

  for (const dir of [rootNoticesDir, pluginNoticesDir]) {
    await copyFile(occtLicenseSrc, path.join(dir, 'occt-import-js-LGPL-2.1.md'));
    await copyFile(fileURLToPath(import.meta.url), path.join(dir, 'occt-import-js-csp-rewrite.mjs'));
    await writeFile(path.join(dir, 'rust-stdlib-MIT-Apache-2.0.txt'), rustStdlibLicense + '\n', 'utf8');
    await writeFile(path.join(dir, 'draco-Apache-2.0.txt'), dracoLicenseText, 'utf8');
    await writeFile(path.join(dir, 'rhino3dm-MIT.txt'), RHINO3DM_MIT_LICENSE, 'utf8');
    await writeFile(path.join(dir, 'meshoptimizer-MIT.txt'), MESHOPTIMIZER_MIT_LICENSE + '\n', 'utf8');
    await writeFile(path.join(dir, 'BUNDLED_LICENSES.txt'), bundledLicensesTxt, 'utf8');
  }
  await writeFile(path.join(root, 'THIRD_PARTY_NOTICES.md'), noticesMd, 'utf8');
  await writeFile(path.join(root, 'plugin', 'THIRD_PARTY_NOTICES.md'), noticesMd, 'utf8');

  const rawHtml = await readFile(builtHtml, 'utf8');
  const htmlLicenseComment = `<!--\n${sanitizeHtmlComment(bundledLicensesTxt)}\n-->\n`;
  const htmlWithNotices = rawHtml.startsWith('<!doctype html>') || rawHtml.startsWith('<!DOCTYPE html>')
    ? rawHtml.replace(/^(<!doctype html>\s*)/i, `$1\n${htmlLicenseComment}`)
    : htmlLicenseComment + rawHtml;
  await writeFile(outHtml, htmlWithNotices, 'utf8');

  const htmlText = await readFile(outHtml, 'utf8');
  const jitlessIdx = htmlText.indexOf('jitless:');
  if (jitlessIdx < 0) {
    throw new Error('Built workspace.html is missing Zod jitless CSP initialization.');
  }
  if (/\bnew\s+Function\b|\beval\s*\(/u.test(htmlText)) {
    throw new Error('Built workspace.html contains dynamic code evaluation disallowed by host CSP.');
  }
  if (!htmlText.includes('Permission is hereby granted, free of charge')) {
    throw new Error('Built workspace.html is missing bundled MIT license permission text.');
  }

  const [htmlStat, wasmStat] = await Promise.all([stat(outHtml), stat(path.join(wasmDir, 'occt-import-js.wasm'))]);
  console.log(JSON.stringify({
    workspaceHtmlBytes: htmlStat.size,
    occtWasmBytes: wasmStat.size,
    bundledPackages: allRecords.length,
    jitlessIndex: jitlessIdx,
  }));
}
