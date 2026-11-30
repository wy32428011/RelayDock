"""从已发布的 GitHub Release 复制两个完整的 Windows 安装包，不复制仓库。"""

import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
from tempfile import TemporaryDirectory
from urllib.error import HTTPError, URLError
from urllib.parse import quote, unquote, urlencode, urljoin, urlsplit
from urllib.request import build_opener, HTTPRedirectHandler, Request

sys.path.insert(0, str(Path(__file__).resolve().parent))  # -I，只加载受信任的同级脚本。
from gitee_packages import upload_lfs

API = 'https://gitee.com/api/v5/'
TAG = re.compile(r'v[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?')


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


http = build_opener(NoRedirect)


def gitee(path, method='GET', data=None, *, missing_ok=False, **query):
    url = API + path + ('?' + urlencode(query) if query else '')
    body = None if method == 'GET' else json.dumps(data).encode()
    headers = {'Authorization': 'token ' + os.environ['GITEE_TOKEN'], 'Content-Type': 'application/json'}
    try:
        with http.open(Request(url, data=body, method=method, headers=headers), timeout=60) as response:
            return json.load(response)
    except HTTPError as error:
        if missing_ok and error.code == 404:
            return None
        raise RuntimeError(f'Gitee {method} {path} 返回 HTTP {error.code}，请检查仓库、权限及容量。') from None
    except URLError:
        raise RuntimeError(f'无法连接 Gitee 接口 {path}') from None


def gh_json(*args):
    return json.loads(subprocess.check_output(['gh', 'api', *args]))


def releases(repo, selection):
    path = f'repos/{repo}/releases'
    if selection == 'all':
        pages = gh_json('--paginate', '--slurp', path + '?per_page=100')
        found = [r for page in pages for r in page if not r['draft'] and TAG.fullmatch(r['tag_name'])][::-1]
        if not found:
            raise ValueError('没有可补发的已发布版本。')
        return found
    if selection != 'latest' and not TAG.fullmatch(selection):
        raise ValueError('版本必须是 v<版本号>、latest 或 all。')
    release = gh_json(path + ('/latest' if selection == 'latest' else f'/tags/{selection}'))
    if release['draft']:
        raise ValueError('不向 Gitee 发送草稿版本。')
    return [release]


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


def download_installers(tmp, repo, tag):
    def download(name, directory):
        directory.mkdir()
        path = directory / name
        subprocess.run(['gh', 'release', 'download', tag, '--repo', repo,
                        '--pattern', name, '--output', str(path)], check=True)
        return path

    installer_names(tag)  # 在使用远端标签构造参数或文件名之前验证。
    sums = download('SHA256SUMS.txt', tmp / 'manifest')  # 仅在 runner 上读取，不上传。
    files = {}
    for idx, (name, digest) in enumerate(expected_hashes(tag, sums.read_text(encoding='utf-8')).items()):
        path = download(name, tmp / f'installer-{idx}')
        with path.open('rb') as data:
            if hashlib.file_digest(data, 'sha256').hexdigest() != digest:
                raise ValueError(f'{name} 与 GitHub SHA256SUMS.txt 不符，停止上传。')
        files[path] = digest
    return files


def download_hash(url, *, authenticated=True):
    token = os.environ['GITEE_TOKEN']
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


def native_attachments(base, release_id, files):
    endpoint = f'{base}/{release_id}/attach_files'
    existing = {}
    page = 1
    while True:
        batch = gitee(endpoint, page=page, per_page=100)
        for entry in batch:
            existing.setdefault(entry['name'], []).append(entry)
        if len(batch) < 100:
            break
        page += 1
    for path, digest in files.items():
        matches = existing.get(path.name, [])
        if not matches:
            # 令牌从 stdin 作为普通表单内容读取，不放在 URL、命令行或输出里。
            result = subprocess.run(['curl', '--silent', '--show-error', '--proto', '=https', '--max-time', '900',
                                     '--form', 'access_token=<-', '--form', f'file=@{path};type=application/octet-stream',
                                     '--write-out', '\n%{http_code}', API + endpoint],
                                    input=os.environ['GITEE_TOKEN'].encode(), capture_output=True)
            payload, _, status = result.stdout.rpartition(b'\n')
            if result.returncode or status != b'201':
                code = status.decode() if re.fullmatch(rb'[0-9]{3}', status) else '未知'
                raise RuntimeError(f'Gitee 未接收完整文件 {path.name}（HTTP {code}）。'
                                   '请检查附件单文件/总容量和权限；不会自动拆分或改用外链。')
            matches = [json.loads(payload)]
        if len(matches) != 1 or matches[0]['name'] != path.name:
            raise RuntimeError(f'Gitee 附件名称冲突：{path.name}')
        if download_hash(API + f'{endpoint}/{int(matches[0]["id"])}/download') != digest:
            raise RuntimeError(f'Gitee 同名文件与 GitHub 原包不同：{path.name}；未覆盖，请处理冲突后重试。')


def sync_release(repo, target, target_info, mode, release):
    tag = release['tag_name']
    base = f'repos/{quote(target, safe="/")}/releases'
    with TemporaryDirectory(prefix='gitee-installers-') as directory:
        files = download_installers(Path(directory), repo, tag)
        current = gitee(f'{base}/tags/{tag}', missing_ok=True)
        commit = target_info.get('default_branch')
        links = {}
        if mode == 'lfs':
            login = os.environ.get('GITEE_USERNAME') or gitee('user')['login']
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


def main():
    repo, selection = os.environ['GITHUB_REPOSITORY'], os.environ['RELEASE_TAG']
    if sys.argv[1:] == ['--list-tags']:
        tags = [r['tag_name'] for r in releases(repo, selection)]
        if len(tags) > 256:
            raise ValueError('超过 GitHub Actions 单次矩阵的 256 个版本上限，请按版本标签补发。')
        for tag in tags:
            installer_names(tag)
        print('tags=' + json.dumps(tags))
        return
    target = os.environ.get('GITEE_REPOSITORY', '').strip()
    if not re.fullmatch(r'[\w-][\w.-]*/[\w-][\w.-]*', target) or target.endswith('.git'):
        raise ValueError('请设置 Actions 变量 GITEE_REPOSITORY：所有者/仓库名（不含 URL 或 .git）。')
    if not os.environ.get('GITEE_TOKEN'):
        raise ValueError('请把目标仓库的写入令牌保存为 Actions Secret：GITEE_TOKEN。')
    mode = os.environ.get('GITEE_STORAGE') or 'release'
    if mode not in ('release', 'lfs'):
        raise ValueError('GITEE_STORAGE 只支持 release 或 lfs。')
    target_info = gitee('repos/' + quote(target, safe='/'))
    if gh_json(f'repos/{repo}')['visibility'] != 'public' and not target_info.get('private'):
        raise ValueError('非公开源仓库的安装包仅可发往私有下载仓库。')
    for release in releases(repo, selection):
        sync_release(repo, target, target_info, mode, release)


if __name__ == '__main__':
    try:
        main()
    except (ValueError, RuntimeError, subprocess.CalledProcessError) as error:
        sys.exit(str(error))
