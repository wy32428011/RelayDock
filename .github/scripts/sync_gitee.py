"""从已发布的 GitHub Release 复制两个完整的 Windows 安装包，不复制仓库。"""

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
from tempfile import TemporaryDirectory
import time
from urllib.error import HTTPError, URLError
from urllib.parse import quote, unquote, urlencode, urljoin, urlsplit
from urllib.request import build_opener, HTTPRedirectHandler, Request

sys.path.insert(0, str(Path(__file__).resolve().parent))  # -I，只加载受信任的同级脚本。
from gitee_packages import upload_lfs

API = 'https://gitee.com/api/v5/'
GITHUB_API = 'https://api.github.com/'
GITHUB_AUTH_HOSTS = frozenset({'api.github.com', 'github.com'})
REPO_PATTERN = re.compile(r'[\w-][\w.-]*/[\w-][\w.-]*')
TAG = re.compile(r'v[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?')


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


http = build_opener(NoRedirect)


def gitee_token():
    return os.environ['GITEE_TOKEN'].strip()


def github_token():
    return (os.environ.get('GH_TOKEN') or os.environ.get('GITHUB_TOKEN') or '').strip()


def sanitize_secret(text, secret):
    if not text or not secret:
        return text
    cleaned = text.replace(secret, '[REDACTED]')
    encoded = quote(secret, safe='')
    if encoded and encoded != secret:
        cleaned = cleaned.replace(encoded, '[REDACTED]')
    return cleaned


def gitee(path, method='GET', data=None, *, missing_ok=False, **query):
    url = API + path + ('?' + urlencode(query) if query else '')
    body = None if method == 'GET' else json.dumps(data).encode()
    headers = {'Authorization': 'token ' + gitee_token(), 'Content-Type': 'application/json'}
    try:
        with http.open(Request(url, data=body, method=method, headers=headers), timeout=60) as response:
            return json.load(response)
    except HTTPError as error:
        if missing_ok and error.code == 404:
            return None
        raise RuntimeError(f'Gitee {method} {path} 返回 HTTP {error.code}，请检查仓库、权限及容量。') from None
    except URLError:
        raise RuntimeError(f'无法连接 Gitee 接口 {path}') from None


def github_open(url, *, accept='application/vnd.github+json', timeout=60, max_attempts=3):
    token = github_token()
    last_error = ''
    for attempt in range(1, max_attempts + 1):
        current_url = url
        try:
            for _ in range(8):
                parsed = urlsplit(current_url)
                headers = {'User-Agent': 'RelayDock-Gitee-Sync'}
                if parsed.hostname in GITHUB_AUTH_HOSTS:
                    headers['Accept'] = accept
                    if token:
                        headers['Authorization'] = 'Bearer ' + token
                try:
                    return http.open(Request(current_url, headers=headers), timeout=timeout)
                except HTTPError as error:
                    if error.code in (301, 302, 303, 307, 308) and error.headers.get('Location'):
                        current_url = urljoin(current_url, error.headers['Location'])
                        target = urlsplit(current_url)
                        if (target.scheme != 'https' or target.username or
                                (token and target.hostname not in GITHUB_AUTH_HOSTS and token in unquote(current_url))):
                            raise RuntimeError('拒绝不安全的 GitHub 下载重定向。') from None
                        continue
                    if error.code in (429, 500, 502, 503, 504) and attempt < max_attempts:
                        last_error = f'HTTP {error.code}'
                        break
                    raise RuntimeError(f'GitHub 请求返回 HTTP {error.code}，请检查仓库、标签或访问限额。') from None
            else:
                raise RuntimeError('GitHub 下载重定向次数过多。')
        except (URLError, TimeoutError, OSError) as error:
            reason = getattr(error, 'reason', error)
            last_error = sanitize_secret(str(reason), token)[:200]
            if attempt >= max_attempts:
                raise RuntimeError(f'无法连接 GitHub（{last_error}），请检查本机网络或代理设置。') from None
        time.sleep(2 * attempt)
    raise RuntimeError(f'无法连接 GitHub（{last_error}），请检查本机网络或代理设置。')


def gh_json(path):
    with github_open(GITHUB_API + path.lstrip('/')) as response:
        return json.load(response)


def releases(repo, selection):
    path = f'repos/{repo}/releases'
    if selection == 'all':
        found = []
        page = 1
        while True:
            batch = gh_json(f'{path}?per_page=100&page={page}')
            found.extend(r for r in batch if not r.get('draft') and TAG.fullmatch(r.get('tag_name', '')))
            if len(batch) < 100:
                break
            page += 1
        found.reverse()
        if not found:
            raise ValueError('没有可补发的已发布版本。')
        return found
    if selection != 'latest' and not TAG.fullmatch(selection):
        raise ValueError('版本必须是 v<版本号>、latest 或 all。')
    release = gh_json(path + ('/latest' if selection == 'latest' else f'/tags/{selection}'))
    if release.get('draft'):
        raise ValueError('不向 Gitee 发送草稿版本。')
    return [release]


def github_asset_source(asset, *, authenticated):
    if authenticated and asset.get('url'):
        return asset['url'], 'application/octet-stream'
    if asset.get('browser_download_url'):
        return asset['browser_download_url'], 'application/octet-stream'
    raise ValueError(f'GitHub 资产缺少下载地址：{asset.get("name", "未知")}')


def installer_names(tag):
    if not TAG.fullmatch(tag):
        raise ValueError('无效安装包版本标签。')
    return [f'RelayDock-{tag[1:]}-win-{arch}.exe' for arch in ('x64', 'arm64')]


def expected_hashes(tag, manifest):
    names = installer_names(tag)
    result = {}
    for line in manifest.splitlines():
        match = re.fullmatch(r'([a-fA-F0-9]{64}) [ *](.+)', line)
        if match and match[2] in names:
            if match[2] in result:
                raise ValueError(f'校验清单中存在重复文件名：{match[2]}')
            result[match[2]] = match[1].lower()
    if set(result) != set(names):
        raise ValueError(f'{tag} 校验清单未列齐 x64 和 ARM64 安装包。')
    return result


def download_installers(tmp, release):
    tag = release['tag_name']
    assets = {entry['name']: entry for entry in release.get('assets', [])}
    authenticated = bool(github_token())

    def download(name, directory):
        asset = assets.get(name)
        if not asset:
            raise ValueError(f'GitHub Release {tag} 缺少文件：{name}')
        directory.mkdir()
        path = directory / name
        url, accept = github_asset_source(asset, authenticated=authenticated)
        size = asset.get('size')
        size_hint = f'（{size / (1024 * 1024):.2f} MiB）' if isinstance(size, int) and size >= 1024 * 1024 else ''
        for attempt in range(1, 4):
            print(f'正在从 GitHub 下载 {name}{size_hint}' + (f'（第 {attempt}/3 次）' if attempt > 1 else '') + '...', flush=True)
            started = time.monotonic()
            hasher = hashlib.sha256()
            written = 0
            try:
                with github_open(url, accept=accept, timeout=180) as response, path.open('wb') as target:
                    while chunk := response.read(1024 * 1024):
                        target.write(chunk)
                        hasher.update(chunk)
                        written += len(chunk)
                elapsed = max(time.monotonic() - started, 0.001)
                if written >= 1024 * 1024:
                    print(f'已下载 {name}（耗时 {elapsed:.1f}s，均速 {written / 1024 / elapsed:.1f} KiB/s）。', flush=True)
                return path, hasher.hexdigest()
            except (URLError, TimeoutError, OSError) as error:
                if attempt >= 3:
                    raise RuntimeError(f'从 GitHub 下载 {name} 中断：{error}') from None
                time.sleep(3 * attempt)

    installer_names(tag)  # 在使用远端标签构造参数或文件名之前验证。
    sums, _ = download('SHA256SUMS.txt', tmp / 'manifest')  # 仅在本地/runner 上读取，不上传。
    files = {}
    for idx, (name, digest) in enumerate(expected_hashes(tag, sums.read_text(encoding='utf-8')).items()):
        path, actual = download(name, tmp / f'installer-{idx}')
        if actual != digest:
            raise ValueError(f'{name} 与 GitHub SHA256SUMS.txt 不符，停止上传。')
        files[path] = digest
    return files


def download_hash(url, *, authenticated=True):
    token = gitee_token()
    for _ in range(6):
        try:
            headers = {'Authorization': 'token ' + token} if authenticated and urlsplit(url).netloc == 'gitee.com' else {}
            with http.open(Request(url, headers=headers), timeout=180) as response:
                return hashlib.file_digest(response, 'sha256').hexdigest()
        except HTTPError as error:
            if error.code not in (301, 302, 303, 307, 308) or not error.headers.get('Location'):
                raise RuntimeError(f'无法从 Gitee 回读安装包：HTTP {error.code}') from None
            url = urljoin(url, error.headers['Location'])
            parsed = urlsplit(url)
            # CDN 临时 URL 可以跨域，但绝不携带 Gitee 私人令牌跟随跨域重定向。
            if parsed.scheme != 'https' or parsed.username or (parsed.hostname != 'gitee.com' and token in unquote(url)):
                raise RuntimeError('拒绝不安全的安装包下载重定向。')
        except URLError:
            raise RuntimeError('从 Gitee 回读安装包时连接失败。') from None
    raise RuntimeError('Gitee 安装包下载重定向次数过多。')


def parse_upload_output(stdout):
    payload, _, meta = stdout.rpartition(b'\n')
    parts = meta.decode('utf-8', errors='replace').strip().split('\t')
    code = parts[0] if parts and re.fullmatch(r'[0-9]{3}', parts[0]) else '未知'
    size_upload = int(parts[1]) if len(parts) > 1 and parts[1].isdigit() else None
    try:
        speed_upload = float(parts[2]) if len(parts) > 2 else None
    except ValueError:
        speed_upload = None
    try:
        time_total = float(parts[3]) if len(parts) > 3 else None
    except ValueError:
        time_total = None
    return payload, code, size_upload, speed_upload, time_total


def extract_gitee_message(payload, secret):
    if not payload:
        return ''
    text = payload.decode('utf-8', errors='replace').strip()
    if not text:
        return ''
    try:
        parsed = json.loads(text)
    except ValueError:
        parsed = None
    if isinstance(parsed, dict):
        msg = parsed.get('message') or parsed.get('error') or ''
        if isinstance(msg, (list, dict)):
            msg = json.dumps(msg, ensure_ascii=False)
        text = str(msg).strip()
    return sanitize_secret(text, secret)[:240]


def is_retryable_upload_failure(returncode, http_code):
    if returncode != 0:
        return True
    return http_code in {'000', '408', '429', '500', '502', '503', '504', '未知'}


def list_attachments(endpoint):
    existing = {}
    page = 1
    while True:
        batch = gitee(endpoint, page=page, per_page=100)
        for entry in batch:
            existing.setdefault(entry['name'], []).append(entry)
        if len(batch) < 100:
            break
        page += 1
    return existing


def upload_attachment(endpoint, path, *, max_attempts=3):
    token = gitee_token()
    total_bytes = path.stat().st_size
    total_mib = total_bytes / (1024 * 1024)
    last_detail = ''
    for attempt in range(1, max_attempts + 1):
        if attempt > 1:
            existing = list_attachments(endpoint).get(path.name, [])
            if existing:
                print(f'重试前检测到 Gitee 已存在 {path.name}，跳过重复上传并直接校验 SHA-256。', flush=True)
                return existing
        print(f'开始上传 {path.name}（{total_mib:.2f} MiB）到 Gitee（第 {attempt}/{max_attempts} 次）...', flush=True)
        # 令牌从 stdin 作为普通表单内容读取，不放在 URL、命令行或输出里；
        # 强制 HTTP/1.1 并关闭 Expect: 100-continue，避免大附件上传卡死或误报 HTTP 100。
        result = subprocess.run(['curl', '--silent', '--show-error', '--proto', '=https', '--http1.1',
                                 '--header', 'Expect:', '--connect-timeout', '30',
                                 '--speed-limit', '10240', '--speed-time', '90', '--max-time', '1800',
                                 '--form', 'access_token=<-', '--form', f'file=@"{path.as_posix()}";type=application/octet-stream',
                                 '--write-out', '\n%{http_code}\t%{size_upload}\t%{speed_upload}\t%{time_total}',
                                 API + endpoint],
                                input=token.encode(), capture_output=True)
        payload, code, size_upload, speed_upload, time_total = parse_upload_output(result.stdout)
        if result.returncode == 0 and code == '201':
            speed_kib = (speed_upload or 0.0) / 1024
            elapsed = time_total or 0.0
            print(f'上传完成 {path.name}（耗时 {elapsed:.1f}s，均速 {speed_kib:.1f} KiB/s），开始回读校验 SHA-256...', flush=True)
            return [json.loads(payload)]
        details = [f'HTTP {code}']
        if result.returncode:
            details.append(f'curl 退出码 {result.returncode}')
        if size_upload is not None:
            details.append(f'已传 {size_upload / (1024 * 1024):.2f}/{total_mib:.2f} MiB')
        if speed_upload is not None:
            details.append(f'均速 {speed_upload / 1024:.1f} KiB/s')
        if time_total is not None:
            details.append(f'耗时 {time_total:.1f}s')
        stderr_msg = sanitize_secret(result.stderr.decode('utf-8', errors='replace').strip(), token)[:240]
        if stderr_msg:
            details.append(f'curl: {stderr_msg}')
        api_msg = extract_gitee_message(payload, token)
        if api_msg:
            details.append(f'Gitee 返回: {api_msg}')
        last_detail = '；'.join(details)
        if attempt < max_attempts and is_retryable_upload_failure(result.returncode, code):
            wait_seconds = 5 * attempt
            print(f'上传 {path.name} 遇到可重试错误（{last_detail}），{wait_seconds}s 后重试...', flush=True)
            time.sleep(wait_seconds)
            continue
        break
    raise RuntimeError(f'Gitee 未接收完整文件 {path.name}（{last_detail}）。'
                       '请检查附件单文件/总容量、网络稳定性与权限；不会自动拆分或改用外链。')


def native_attachments(base, release_id, files):
    endpoint = f'{base}/{release_id}/attach_files'
    existing = list_attachments(endpoint)
    for path, digest in files.items():
        matches = existing.get(path.name, [])
        if not matches:
            matches = upload_attachment(endpoint, path)
        if len(matches) != 1 or matches[0]['name'] != path.name:
            raise RuntimeError(f'Gitee 附件名称冲突：{path.name}')
        if download_hash(API + f'{endpoint}/{int(matches[0]["id"])}/download') != digest:
            raise RuntimeError(f'Gitee 同名文件与 GitHub 原包不同：{path.name}；未覆盖，请处理冲突后重试。')


def sync_release(target, target_info, mode, release, *, gitee_username=''):
    tag = release['tag_name']
    base = f'repos/{quote(target, safe="/")}/releases'
    with TemporaryDirectory(prefix='gitee-installers-') as directory:
        files = download_installers(Path(directory), release)
        current = gitee(f'{base}/tags/{tag}', missing_ok=True)
        commit = target_info.get('default_branch')
        links = {}
        if mode == 'lfs':
            login = gitee_username or gitee('user')['login']
            commit, links = upload_lfs(target, tag, files, login)
            for path, digest in files.items():
                # 公共下载仓库必须能像普通用户一样取回完整 EXE，而非仅管理员可读的指针。
                if download_hash(links[path.name], authenticated=bool(target_info.get('private'))) != digest:
                    raise RuntimeError(f'Gitee 下载地址未返回完整原包：{path.name}；不会发布此链接。')
        elif not commit or target_info.get('empty_repo') is True:
            raise ValueError('请先在 Gitee 下载仓库创建 README，使发行标签有本仓提交可引用。')
        fields = {'tag_name': tag, 'name': f'RelayDock {tag}', 'prerelease': release['prerelease']}
        lines = ['Windows 完整安装包（SHA-256）', '']
        for path, digest in files.items():
            name = f'[{path.name}]({links[path.name]})' if links else path.name
            lines.append(f'- {name}：`{digest}`')
        body = '\n'.join(lines)
        if current is None:
            current = gitee(base, 'POST', {**fields, 'target_commitish': commit,
                                            'body': body if links else '安装包同步尚未完成；两份文件均校验通过后将列出 SHA-256。'})
        if mode == 'release':
            native_attachments(base, current['id'], files)
        if current.get('body') != body or any(current.get(k) != v for k, v in fields.items()):
            gitee(f'{base}/{current["id"]}', 'PATCH', {**fields, 'body': body})
        print(f'{tag}：两个完整 EXE 已在 Gitee 校验通过。', flush=True)


def parse_args(argv=None):
    parser = argparse.ArgumentParser(description='从 GitHub Release 复制两个完整 Windows 安装包到 Gitee。')
    parser.add_argument('--list-tags', action='store_true', help='仅输出待同步的版本标签列表（供 GitHub Actions 使用）')
    parser.add_argument('--repo', default='', help='GitHub 源仓库（所有者/仓库名），默认读取 GITHUB_REPOSITORY')
    parser.add_argument('--tag', default='', help='版本标签（v<版本号>、latest 或 all），默认读取 RELEASE_TAG')
    parser.add_argument('--gitee-repo', default='', help='Gitee 目标仓库（所有者/仓库名），默认读取 GITEE_REPOSITORY')
    parser.add_argument('--storage', default='', help='存储模式（release 或 lfs），默认读取 GITEE_STORAGE')
    parser.add_argument('--gitee-username', default='', help='可选：lfs 模式下的 Gitee 登录名，默认读取 GITEE_USERNAME')
    return parser.parse_args(argv)


def main(argv=None):
    if hasattr(sys.stdout, 'reconfigure'):
        sys.stdout.reconfigure(errors='replace')
    args = parse_args(argv)
    repo = (args.repo or os.environ.get('GITHUB_REPOSITORY', '')).strip()
    selection = (args.tag or os.environ.get('RELEASE_TAG', '') or 'latest').strip()
    if not REPO_PATTERN.fullmatch(repo) or repo.endswith('.git'):
        raise ValueError('请通过 --repo 或环境变量 GITHUB_REPOSITORY 指定 GitHub 源仓库（所有者/仓库名）。')
    if args.list_tags:
        tags = [r['tag_name'] for r in releases(repo, selection)]
        if len(tags) > 256:
            raise ValueError('超过 GitHub Actions 单次矩阵的 256 个版本上限，请按版本标签补发。')
        for tag in tags:
            installer_names(tag)
        print('tags=' + json.dumps(tags))
        return
    target = (args.gitee_repo or os.environ.get('GITEE_REPOSITORY', '')).strip()
    if not REPO_PATTERN.fullmatch(target) or target.endswith('.git'):
        raise ValueError('请通过 --gitee-repo 或 Actions 变量 GITEE_REPOSITORY 设置目标仓库：所有者/仓库名（不含 URL 或 .git）。')
    if not os.environ.get('GITEE_TOKEN', '').strip():
        raise ValueError('请通过环境变量或 Actions Secret 提供目标仓库写入令牌：GITEE_TOKEN。')
    mode = (args.storage or os.environ.get('GITEE_STORAGE') or 'release').strip()
    if mode not in ('release', 'lfs'):
        raise ValueError('GITEE_STORAGE 只支持 release 或 lfs。')
    gitee_username = (args.gitee_username or os.environ.get('GITEE_USERNAME', '')).strip()
    target_info = gitee('repos/' + quote(target, safe='/'))
    source_info = gh_json(f'repos/{repo}')
    source_public = source_info.get('visibility') == 'public' or source_info.get('private') is False
    if not source_public and not target_info.get('private'):
        raise ValueError('非公开源仓库的安装包仅可发往私有下载仓库。')
    for release in releases(repo, selection):
        sync_release(target, target_info, mode, release, gitee_username=gitee_username)


if __name__ == '__main__':
    try:
        main()
    except (ValueError, RuntimeError, subprocess.CalledProcessError) as error:
        sys.exit(str(error))
