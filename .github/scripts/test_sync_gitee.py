"""CI 在接触真实 Gitee 凭据前检查安装包白名单。"""

from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
from sync_gitee import (
    expected_hashes,
    extract_gitee_message,
    github_asset_source,
    installer_names,
    is_retryable_upload_failure,
    parse_args,
    parse_upload_output,
    sanitize_secret,
)


class InstallersTest(unittest.TestCase):
    tag = 'v0.1.7'
    x64 = 'RelayDock-0.1.7-win-x64.exe'
    arm64 = 'RelayDock-0.1.7-win-arm64.exe'
    digest = 'ab' * 32

    def test_only_versioned_windows_installers(self):
        manifest = '\r\n'.join(f'{self.digest}  {name}' for name in
                               (self.x64, self.arm64, 'ci.zip', 'old.exe', 'BUILD.json'))
        self.assertEqual(expected_hashes(self.tag, manifest),
                         {self.x64: self.digest, self.arm64: self.digest})

    def test_missing_or_duplicate_architecture_fails(self):
        x64 = f'{self.digest} *{self.x64}\n'
        for manifest in (x64, x64 * 2 + f'{self.digest}  {self.arm64}'):
            with self.subTest(manifest=manifest), self.assertRaises(ValueError):
                expected_hashes(self.tag, manifest)

    def test_invalid_tags_are_not_paths_or_patterns(self):
        for tag in ('../v0.1.7', 'v0.1.*', '--help'):
            with self.assertRaises(ValueError):
                installer_names(tag)

    def test_parse_upload_output_and_diagnostics(self):
        stdout = b'{"id": 42, "name": "RelayDock-0.1.8-win-x64.exe"}\n201\t125829120\t2097152.5\t60.0'
        payload, code, size_upload, speed_upload, time_total = parse_upload_output(stdout)
        self.assertIn(b'"id": 42', payload)
        self.assertEqual(code, '201')
        self.assertEqual(size_upload, 125829120)
        self.assertAlmostEqual(speed_upload, 2097152.5)
        self.assertAlmostEqual(time_total, 60.0)

    def test_extract_gitee_message_redacts_secret(self):
        secret = 'tok/123+abc'
        payload = f'{{"message": "文件过大，token={secret}"}}'.encode()
        self.assertEqual(extract_gitee_message(payload, secret), '文件过大，token=[REDACTED]')
        self.assertEqual(sanitize_secret('url?access_token=tok%2F123%2Babc', secret), 'url?access_token=[REDACTED]')

    def test_retryable_upload_failures(self):
        self.assertTrue(is_retryable_upload_failure(28, '000'))
        self.assertTrue(is_retryable_upload_failure(0, '502'))
        self.assertFalse(is_retryable_upload_failure(0, '413'))
        self.assertFalse(is_retryable_upload_failure(0, '400'))

    def test_github_asset_source_and_cli_args(self):
        asset = {
            'name': self.x64,
            'url': 'https://api.github.com/repos/org/repo/releases/assets/1',
            'browser_download_url': 'https://github.com/org/repo/releases/download/v0.1.7/RelayDock-0.1.7-win-x64.exe',
        }
        self.assertEqual(github_asset_source(asset, authenticated=True)[0], asset['url'])
        self.assertEqual(github_asset_source(asset, authenticated=False)[0], asset['browser_download_url'])
        parsed = parse_args(['--repo', 'org/repo', '--gitee-repo', 'g/dl', '--tag', 'v0.1.8', '--storage', 'lfs'])
        self.assertEqual((parsed.repo, parsed.gitee_repo, parsed.tag, parsed.storage), ('org/repo', 'g/dl', 'v0.1.8', 'lfs'))


if __name__ == '__main__':
    unittest.main()
