"""Tests for tools/ego-zip.py: the real ZIP passes, and fixture ZIPs that
each break one review rule fail with that rule's error.

Run with: python3 -m unittest discover -s linux/usagebar-gnome/tests -p 'test_*.py'
"""

import contextlib
import importlib.util
import io
import json
import os
import tempfile
import unittest
import zipfile

TOOL = os.path.join(os.path.dirname(__file__), '..', 'tools', 'ego-zip.py')
spec = importlib.util.spec_from_file_location('ego_zip', TOOL)
ego = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ego)

SCHEMA = 'schemas/org.gnome.shell.extensions.usagebar.gschema.xml'


class EgoZipTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.zip_path = ego.build(cls.tmp.name)
        with zipfile.ZipFile(cls.zip_path) as zf:
            cls.entries = {name: zf.read(name) for name in zf.namelist()}

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def fixture(self, name, replace=None, drop=()):
        files = {k: v for k, v in self.entries.items() if k not in drop}
        files.update(replace or {})
        path = os.path.join(self.tmp.name, f'{name}.zip')
        with zipfile.ZipFile(path, 'w') as zf:
            for arcname, data in files.items():
                zf.writestr(arcname, data)
        return ego.lint(path)

    def metadata_with(self, **changes):
        meta = json.loads(self.entries['metadata.json'])
        meta.update(changes)
        return {'metadata.json': json.dumps(meta)}

    def assert_error(self, report, fragment):
        self.assertTrue(any(fragment in e for e in report.errors),
                        f'expected an error containing {fragment!r}, got {report.errors}')

    def test_real_zip_passes(self):
        report = ego.lint(self.zip_path)
        self.assertEqual(report.errors, [])

    def test_real_zip_has_only_allowlisted_files(self):
        names = set(self.entries)
        self.assertIn('LICENSE', names)
        self.assertIn('extension.js', names)
        self.assertIn('prefs.js', names)
        self.assertIn(SCHEMA, names)
        self.assertFalse([n for n in names if 'ProviderIcon' in n or n.startswith(('tests/', 'tools/'))])
        self.assertEqual(sorted(n for n in names if n.startswith('icons/')),
                         ['icons/usagebar-machine-symbolic.svg', 'icons/usagebar-machines-symbolic.svg'])
        self.assertNotIn('schemas/gschemas.compiled', names)
        self.assertNotIn('version', json.loads(self.entries['metadata.json']))

    def test_build_stamps_version_name(self):
        with tempfile.TemporaryDirectory() as out:
            with zipfile.ZipFile(ego.build(out, version_name='1.2.3')) as zf:
                self.assertEqual(json.loads(zf.read('metadata.json'))['version-name'], '1.2.3')

    def test_binary_fails(self):
        self.assert_error(self.fixture('elf', {'helper.js': b'\x7fELF\x02\x01\x01' + b'\0' * 64}), 'ELF binary')

    def test_extra_file_fails(self):
        self.assert_error(self.fixture('extra', {'tests/renderstate.test.mjs': b'// test'}), 'not in the EGO allowlist')

    def test_provider_logo_fails(self):
        self.assert_error(self.fixture('logo', {'icons/ProviderIcon-claude.svg': b'<svg/>'}), 'provider brand logo')

    def test_own_symbolic_icons_pass_but_other_icons_fail(self):
        for name in ego.OWN_ICONS:
            self.assertIn(f'icons/{name}', self.entries)
        report = self.fixture('brand', {'icons/claude-symbolic.svg': b'<svg/>',
                                        'icons/ProviderIcon-codex.svg': b'<svg/>'})
        self.assertEqual(sorted(e for e in report.errors if e.startswith('icons/')), [
            'icons/ProviderIcon-codex.svg: not in the EGO allowlist',
            'icons/ProviderIcon-codex.svg: provider brand logo',
            'icons/claude-symbolic.svg: not in the EGO allowlist',
        ])

    def test_version_key_fails(self):
        self.assert_error(self.fixture('version', self.metadata_with(version=3)), '"version"')

    def test_version_name_with_hyphen_fails(self):
        self.assert_error(self.fixture('vname-hyphen', self.metadata_with(**{'version-name': '1.2.0-rc.1'})),
                          'version-name "1.2.0-rc.1"')

    def test_version_name_too_long_fails(self):
        self.assert_error(self.fixture('vname-long', self.metadata_with(**{'version-name': '1.2.0 rc.1 ' + 'x' * 8})),
                          'must be 1-16 letters')

    def test_prerelease_version_name_passes(self):
        report = self.fixture('vname-rc', self.metadata_with(**{'version-name': '1.2.0 rc.1'}))
        self.assertEqual(report.errors, [])

    def test_branch_version_name_fails(self):
        self.assert_error(self.fixture('vname-main', self.metadata_with(**{'version-name': '1.1.0 main'})),
                          'not a release version')

    def test_build_refuses_branch_version_name(self):
        with tempfile.TemporaryDirectory() as out, self.assertRaises(SystemExit) as raised:
            ego.build(out, version_name='1.1.0 main')
        self.assertIn('not a release version', str(raised.exception.code))

    def test_unknown_metadata_key_fails(self):
        self.assert_error(self.fixture('key', self.metadata_with(homepage='x')), 'unknown key "homepage"')

    def test_unstable_shell_version_fails(self):
        self.assert_error(self.fixture('shell', self.metadata_with(**{'shell-version': ['50', '51.beta']})),
                          'shell-version "51.beta"')

    def test_bad_uuid_fails(self):
        self.assert_error(self.fixture('uuid', self.metadata_with(uuid='usagebar')), 'uuid')
        self.assert_error(self.fixture('uuid2', self.metadata_with(uuid='usagebar@gnome.org')), 'gnome.org')

    def test_bad_schema_path_fails(self):
        xml = self.entries[SCHEMA].replace(b'path="/org/gnome/shell/extensions/usagebar/"', b'path="/com/example/usagebar/"')
        self.assertNotEqual(xml, self.entries[SCHEMA])
        self.assert_error(self.fixture('schema-path', {SCHEMA: xml}), 'schema path "/com/example/usagebar/"')

    def test_bad_schema_id_fails(self):
        xml = self.entries[SCHEMA].replace(b'id="org.gnome.shell.extensions.usagebar"', b'id="com.example.usagebar"')
        self.assert_error(self.fixture('schema-id', {SCHEMA: xml}), 'schema id "com.example.usagebar"')

    def test_missing_schema_fails(self):
        self.assert_error(self.fixture('no-schema', drop=(SCHEMA,)), 'no schema XML')

    def test_minified_js_fails(self):
        minified = ('var a=1;' * 400).encode()
        self.assert_error(self.fixture('minified', {'renderstate.js': minified}), 'minified')

    def test_gtk_in_shell_process_fails(self):
        js = self.entries['statusscopes.js'] + b"\nimport Gtk from 'gi://Gtk';\n"
        self.assert_error(self.fixture('gtk', {'statusscopes.js': js}), 'imports Gtk into the gnome-shell process')

    def test_deprecated_module_fails(self):
        js = self.entries['statusscopes.js'] + b'\nconst Lang = imports.lang;\n'
        self.assert_error(self.fixture('lang', {'statusscopes.js': js}), 'deprecated module imports.lang')

    def test_smoke_module_fails(self):
        for i, name in enumerate(('uismoke.js', 'fakeserve.js', 'lib/uismoke.js')):
            self.assert_error(self.fixture(f'smoke-module{i}', {name: b'// test\n'}),
                              f'{name}: UI smoke module')

    def test_smoke_marker_fails(self):
        css = b'/* one */\n/* ui-smoke-loader:begin */\n'
        self.assert_error(self.fixture('smoke-marker', {'stylesheet.css': css}), 'stylesheet.css:2: UI smoke marker')

    def test_smoke_variable_fails(self):
        js = b"// one\n// two\nconst name = 'USAGEBAR_UI_SMOKE_RESULT';\n"
        self.assert_error(self.fixture('smoke-variable', {'statusscopes.js': js}),
                          'statusscopes.js:3: UI smoke variable USAGEBAR_UI_SMOKE_RESULT')

    def test_build_is_byte_identical(self):
        with tempfile.TemporaryDirectory() as out:
            with open(ego.build(out), 'rb') as again, open(self.zip_path, 'rb') as first:
                self.assertEqual(again.read(), first.read())

    def test_real_modules_leave_the_smoke_out(self):
        modules = ego.shipped_modules()
        for name in ('extension.js', 'prefs.js', 'gnomehost.js'):
            self.assertIn(name, modules)
        for name in ('uismoke.js', 'fakeserve.js'):
            self.assertNotIn(name, modules)
        text = modules['extension.js']
        for left in ('ui-smoke-loader', 'USAGEBAR_UI_SMOKE_', 'uismoke'):
            self.assertNotIn(left, text)
        self.assertRegex(text, r'\n    enable\(\) \{\n[^}]*\n        this\._start\(createGnomeHost\);\n    \}\n')

    def test_modules_command_writes_what_the_zip_holds(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = os.path.join(tmp, 'new', 'dir')
            printed = io.StringIO()
            with contextlib.redirect_stdout(printed):
                self.assertEqual(ego.main(['modules', '--out', out]), 0)
                with open(os.path.join(out, 'other.txt'), 'w', encoding='utf-8') as f:
                    f.write('keep')
                self.assertEqual(ego.main(['modules', '--out', out]), 0)
            written = {}
            for name in os.listdir(out):
                with open(os.path.join(out, name), 'rb') as f:
                    written[name] = f.read()
        self.assertEqual(written.pop('other.txt'), b'keep')
        self.assertEqual(written, {k: v for k, v in self.entries.items() if k.endswith('.js')})
        self.assertIn(f'{len(written)} modules', printed.getvalue())

    def test_modules_command_refuses_the_source_directory(self):
        with tempfile.TemporaryDirectory() as tmp:
            link = os.path.join(tmp, 'link')
            os.symlink(tmp, link)
            with self.assertRaises(SystemExit) as raised:
                ego.write_modules(link, src=tmp)
        self.assertIn('is the source', str(raised.exception.code))


class ShippedModulesTests(unittest.TestCase):
    BEGIN = '        // ui-smoke-loader:begin\n'
    END = '        // ui-smoke-loader:end\n'
    LOAD = "        import('./uismoke.js');\n"
    # The CRLF, the accent and the missing last newline must survive.
    HEAD = "import {a} from './shared.js';\r\n// caf\u00e9\nexport default class X {\n    enable() {\n"
    TAIL = '        this._start(a);\n    }\n}'

    def modules(self, block, shared='export const a = 1;\n'):
        files = {
            'extension.js': self.HEAD + block + self.TAIL,
            'prefs.js': "import {a} from './shared.js';\n",
            'shared.js': shared,
            'uismoke.js': "import {b} from './fakeserve.js';\nimport {c} from './smokeonly.js';\n",
            'fakeserve.js': 'export const b = 1;\n',
            'smokeonly.js': 'export const c = 1;\n',
        }
        with tempfile.TemporaryDirectory() as src:
            for name, text in files.items():
                with open(os.path.join(src, name), 'w', encoding='utf-8', newline='') as f:
                    f.write(text)
            return ego.shipped_modules(src)

    def test_one_block_is_cut_and_the_rest_is_unchanged(self):
        modules = self.modules(self.BEGIN + self.LOAD + self.END)
        self.assertEqual(list(modules), ['extension.js', 'prefs.js', 'shared.js'])
        self.assertEqual(modules['extension.js'], self.HEAD + self.TAIL)
        self.assertEqual(modules['shared.js'], 'export const a = 1;\n')

    def test_static_import_inside_the_block_stays_out(self):
        modules = self.modules(self.BEGIN + "import {c} from './smokeonly.js';\n" + self.END)
        self.assertNotIn('smokeonly.js', modules)

    def test_wrong_markers_fail(self):
        pair = self.BEGIN + self.LOAD + self.END
        cases = {
            'none': self.LOAD,
            'repeated': pair + pair,
            'two begins': self.BEGIN + pair,
            'two ends': pair + self.END,
            'only begin': self.BEGIN + self.LOAD,
            'only end': self.LOAD + self.END,
            'reversed': self.END + self.LOAD + self.BEGIN,
            'not on its own line': self.LOAD.rstrip() + self.BEGIN + self.END,
            'a third one beside code': pair + self.LOAD.rstrip() + self.BEGIN,
        }
        for case, block in cases.items():
            with self.subTest(case), self.assertRaises(SystemExit) as raised:
                self.modules(block)
            self.assertIn('ego-zip: extension.js: needs exactly one', str(raised.exception.code))

    def test_marker_in_another_module_fails(self):
        for marker in (self.BEGIN, self.END):
            with self.subTest(marker), self.assertRaises(SystemExit) as raised:
                self.modules(self.BEGIN + self.LOAD + self.END, shared='export const a = 1;\n' + marker)
            self.assertIn('ego-zip: shared.js:2:', str(raised.exception.code))


class StripJsTests(unittest.TestCase):
    def test_comments_strings_and_regex_are_blanked_with_offsets_kept(self):
        src = "const a = '{'; // }\nconst r = /[{]/g; const t = `x${ {b: 1}.b }y`;\n"
        out = ego.strip_js(src)
        self.assertEqual(len(out), len(src))
        self.assertEqual(out.count('\n'), src.count('\n'))
        self.assertEqual(out.count('{'), out.count('}'))
        self.assertNotIn("'{'", out)

    def test_module_scope_gi_call_is_reported(self):
        code = ego.strip_js(
            "function lang() { return GLib.get_language_names(); }\n"
            "const L = lang();\n"
            "export default class X { enable() { GLib.idle_add(0, () => false); } }\n")
        found = [what for _pos, what in ego.module_scope_work(code)]
        self.assertEqual(found, ['lang() (calls GI)'])


if __name__ == '__main__':
    unittest.main()
