"""Configure and publish the owner approval gate without bypassing GitHub rules."""

import json
import time
import urllib.error
import urllib.parse
import urllib.request

from approved_frontend_release import (
    ENVIRONMENT, NoRedirect, REPOSITORY, REVISION, Refused, WORKFLOW, WORKFLOW_ID,
    matches, positive, require, strict_json,
)


REPOSITORY_ID = 843231680
STAGE = 'LEASEWEB_FRONTEND_STAGE_ENABLED'
APPROVAL = 'LEASEWEB_FRONTEND_APPROVAL_ENABLED'
ENV_PATH = '/environments/' + ENVIRONMENT
BRANCH_PATH = ENV_PATH + '/deployment-branch-policies'
MAIN_POLICY = {'protected_branches': False, 'custom_branch_policies': True}
UUID = r'[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'


class GitHubSetup:
    """Use the owner's GitHub CLI credential in the local setup process."""

    def __init__(self, token, *, opener=None, sleep=time.sleep, monotonic=time.monotonic):
        require(matches(r'(?:gh[opu]|github_pat)_[A-Za-z0-9_]{20,512}', token),
                'GitHub CLI did not return a valid user credential.')
        self._token = token
        self._opener = opener or urllib.request.build_opener(NoRedirect)
        self._sleep = sleep
        self._monotonic = monotonic

    def _call(self, path='', *, method='GET', data=None, ok=(200,), allow=(), identity=False):
        url = 'https://api.github.com' + ('/user' if identity else '/repos/' + REPOSITORY + path)
        request = urllib.request.Request(url, method=method, headers={
            'Accept': 'application/vnd.github+json',
            'Authorization': 'Bearer ' + self._token,
            'Content-Type': 'application/json',
            'User-Agent': 'codex-christi-frontend-setup',
            'X-GitHub-Api-Version': '2026-03-10',
        }, data=json.dumps(data).encode('ascii') if data is not None else None)
        try:
            try:
                response = self._opener.open(request, timeout=15)
            except urllib.error.HTTPError as error:
                response = error
            with response:
                code = response.code
                require(code in (*ok, *allow), f'GitHub rejected {method} {path or "repository access"} (HTTP {code}).')
                if code in allow and code != 409:
                    return code, None
                raw = response.read(2 * 1024**2 + 1)
            require(len(raw) <= 2 * 1024**2, 'GitHub response exceeded the setup size limit.')
            return code, strict_json(raw) if raw else None
        except (OSError, ValueError, UnicodeError) as error:
            raise Refused('Could not read the GitHub setup response.') from error

    def _get(self, path):
        return self._call(path)[1]

    def _main(self):
        head = self._get('/branches/main')
        commit = head.get('commit', {})
        sha, tree = commit.get('sha'), commit.get('commit', {}).get('tree', {}).get('sha')
        require(head.get('name') == 'main' and head.get('protected') is True
                and matches(REVISION, sha) and matches(REVISION, tree), 'Could not verify protected GitHub main.')
        return sha, tree

    def _variables(self, path, names):
        result = {}
        count = 0
        for page in range(1, 35):
            data = self._get(f'{path}?per_page=30&page={page}')
            rows, total = data.get('variables'), data.get('total_count')
            require(isinstance(rows, list) and len(rows) <= 30 and type(total) is int
                    and count + len(rows) <= total <= 1000, 'Could not verify GitHub Actions variables.')
            for row in rows:
                if row.get('name') in names:
                    name, value = row['name'], row.get('value')
                    require(name not in result and isinstance(value, str), 'GitHub Actions variable is ambiguous.')
                    result[name] = value.lower()
            count += len(rows)
            if count == total:
                return result
            require(len(rows) == 30, 'Could not verify all GitHub Actions variables.')
        raise Refused('Could not verify all GitHub Actions variables.')

    def _switches(self, *, allow_enabled=False):
        names = {STAGE, APPROVAL}
        local = self._variables('/actions/variables', names)
        missing = names - local.keys()
        inherited = self._variables('/actions/organization-variables', missing) if missing else {}
        require(local.get(STAGE, inherited.get(STAGE)) in ('false', None),
                'Set the effective staging variable to false before setup to preserve the staged candidate.')
        require(inherited.get(APPROVAL) in ('false', None)
                and local.get(APPROVAL) in (('false', 'true', None) if allow_enabled else ('false', None)),
                'The frontend approval variable must be off before first setup.')
        return local.get(APPROVAL)

    def _owner(self):
        repo = self._get('')
        require(repo.get('id') == REPOSITORY_ID and repo.get('full_name', '').lower() == REPOSITORY.lower()
                and repo.get('private') is False and repo.get('default_branch') == 'main'
                and repo.get('archived') is False and repo.get('permissions', {}).get('admin') is True,
                'Use an administrator account with access to the public Codex Christi frontend repository.')
        actor = self._call(identity=True)[1]
        require(actor.get('type') == 'User' and positive(actor.get('id'))
                and matches(r'[A-Za-z0-9-]{1,39}', actor.get('login')),
                'Could not verify the GitHub administrator account.')
        return actor['id']

    def preflight(self, expected_base, expected_tree):
        require(matches(REVISION, expected_base) and matches(REVISION, expected_tree), 'Invalid reviewed Git revision.')
        owner_id = self._owner()
        main, tree = self._main()
        require(main == expected_base or tree == expected_tree, 'GitHub main changed since this setup was reviewed.')
        self._switches(allow_enabled=tree == expected_tree)
        return owner_id, main

    def _verify_environment(self, env, owner_id):
        rules = env.get('protection_rules', [])
        reviewers = [rule for rule in rules if rule.get('type') == 'required_reviewers']
        require(env.get('name') == ENVIRONMENT and positive(env.get('id'))
                and env.get('can_admins_bypass') is False
                and env.get('deployment_branch_policy') == MAIN_POLICY
                and all(rule.get('type') in ('required_reviewers', 'branch_policy') for rule in rules)
                and len(reviewers) == 1 and reviewers[0].get('prevent_self_review') is False,
                'The existing GitHub environment differs from the reviewed approval rules.')
        members = reviewers[0].get('reviewers', [])
        require(len(members) == 1 and members[0].get('type') == 'User'
                and members[0].get('reviewer', {}).get('id') == owner_id,
                'The GitHub environment must list the signed-in owner as its sole reviewer.')
        return env['id']

    def _main_policy(self, *, allow_empty=False):
        data = self._get(BRANCH_PATH + '?per_page=30')
        rules = data.get('branch_policies', [])
        if allow_empty and data.get('total_count') == 0 and rules == []:
            return False
        require(data.get('total_count') == len(rules) == 1 and rules[0].get('name') == 'main'
                and rules[0].get('type') == 'branch', 'The GitHub environment must allow only the main branch.')
        return True

    def environment(self, owner_id):
        require(positive(owner_id), 'Invalid GitHub reviewer account ID.')
        status, _ = self._call(ENV_PATH, allow=(404,))
        if status == 404:
            self._call(ENV_PATH, method='PUT', data={
                'wait_timer': 0, 'prevent_self_review': False, 'can_admins_bypass': False,
                'reviewers': [{'type': 'User', 'id': owner_id}], 'deployment_branch_policy': MAIN_POLICY,
            }, ok=(200, 201))
        env_id = self._verify_environment(self._get(ENV_PATH), owner_id)
        if not self._main_policy(allow_empty=True):
            self._call(BRANCH_PATH, method='POST', data={'name': 'main', 'type': 'branch'},
                       ok=(200, 201), allow=(303,))
        self._main_policy()
        return env_id

    def _pull_matches(self, pull, branch, candidate, base):
        head, target = pull.get('head', {}), pull.get('base', {})
        require(positive(pull.get('number')) and head.get('ref') == branch and head.get('sha') == candidate
                and target.get('ref') == 'main'
                and all(ref.get('repo', {}).get('id') == REPOSITORY_ID for ref in (head, target))
                and (pull.get('merged') is True or target.get('sha') == base),
                'GitHub pull request differs from the exact reviewed source and destination.')

    def _ci_verified(self, branch, candidate):
        query = urllib.parse.urlencode({'branch': branch, 'event': 'push', 'head_sha': candidate, 'per_page': 10})
        runs = self._get('/actions/workflows/push-to-main.yml/runs?' + query).get('workflow_runs', [])
        return any(run.get('workflow_id') == WORKFLOW_ID and run.get('path') == WORKFLOW
                   and run.get('head_branch') == branch and run.get('head_sha') == candidate
                   and run.get('event') == 'push' and run.get('status') == 'completed'
                   and run.get('conclusion') == 'success'
                   and all(run.get(key, {}).get('id') == REPOSITORY_ID for key in ('repository', 'head_repository'))
                   for run in runs)

    def _merge_request_id(self, response, candidate, *, already_requested=False):
        details = (response or {}).get('details', {})
        # GitHub's default is false. Require an explicit echo for a request
        # already in its queue because it can belong to a different caller.
        no_bypass = details.get('bypass_rules', False if already_requested else None) is False
        require(matches(UUID, details.get('uuid')) and details.get('expected_head_sha') == candidate
                and details.get('merge_action') == 'default' and no_bypass,
                'GitHub merge request did not verify the exact revision and the no-bypass rule.')
        return details['uuid']

    def _wait_for_merge(self, pull_path, candidate, candidate_tree, base, branch, deadline):
        merge_id = None
        request_merge = True
        ci_passed = False
        while self._monotonic() < deadline:
            pull = self._get(pull_path)
            self._pull_matches(pull, branch, candidate, base)
            main, tree = self._main()
            ci_passed = ci_passed or self._ci_verified(branch, candidate)
            if pull.get('merged') is True:
                require(pull.get('merge_commit_sha') == main and tree == candidate_tree,
                        'The merged GitHub main tree differs from the reviewed setup.')
                if ci_passed:
                    return main
            else:
                require(main == base and pull.get('state') == 'open', 'GitHub main or the review request changed during setup.')
                if merge_id:
                    response = self._get(pull_path + '/merge-async/' + merge_id)
                    if response.get('status') == 'pending':
                        require(self._merge_request_id(response, candidate, already_requested=True) == merge_id,
                                'GitHub merge request changed.')
                    else:
                        merge_id = None
                        if response.get('status') == 'failed':
                            print('GitHub declined the automatic merge. Use the normal protected merge in the browser.',
                                  flush=True)
                elif request_merge and ci_passed and pull.get('mergeable_state') == 'clean':
                    request_merge = False
                    self._switches()
                    code, response = self._call(pull_path + '/merge-async', method='PUT',
                                                data={'sha': candidate, 'merge_action': 'default', 'bypass_rules': False},
                                                ok=(200, 202), allow=(400, 403, 404, 405, 409, 422))
                    if code in (202, 409):
                        merge_id = self._merge_request_id(response, candidate, already_requested=code == 202)
                    elif code != 200:
                        print('GitHub requires the normal protected merge in the browser.', flush=True)
            self._sleep(5)
        raise Refused('Timed out waiting for GitHub CI and the protected merge. Rerun setup after both finish.')

    def publish(self, candidate, candidate_tree, base, branch, push_review, timeout=1800):
        require(all(matches(REVISION, value) for value in (candidate, candidate_tree, base))
                and branch == 'codex/leaseweb-frontend-approval-' + candidate[:12],
                'Invalid review commit or branch.')
        main, tree = self._main()
        self._switches(allow_enabled=tree == candidate_tree)
        if tree == candidate_tree:
            return main
        require(main == base, 'GitHub main changed before publishing the reviewed setup.')
        ref_path = '/git/ref/heads/' + branch
        code, ref = self._call(ref_path, allow=(404,))
        if code == 404:
            push_review()
            ref = self._get(ref_path)
        require(ref.get('ref') == 'refs/heads/' + branch and ref.get('object', {}).get('sha') == candidate,
                'The GitHub review branch already points at a different commit.')
        commit = self._get('/git/commits/' + candidate)
        require(commit.get('sha') == candidate and commit.get('tree', {}).get('sha') == candidate_tree
                and [parent.get('sha') for parent in commit.get('parents', [])] == [base],
                'The uploaded review commit differs from the reviewed tree or base.')
        require(self._main()[0] == base, 'GitHub main changed before opening the pull request.')
        query = urllib.parse.urlencode({'head': REPOSITORY.split('/')[0] + ':' + branch,
                                       'base': 'main', 'state': 'open', 'per_page': 30})
        pulls = self._get('/pulls?' + query)
        require(isinstance(pulls, list) and len(pulls) <= 1, 'Found more than one frontend setup pull request.')
        if pulls:
            pull = pulls[0]
        else:
            _, pull = self._call('/pulls', method='POST', data={
                'title': 'Enable owner-approved Leaseweb frontend releases', 'head': branch, 'base': 'main',
                'body': 'Reviewed image-only release setup. GitHub staging stays disabled during installation.',
            }, ok=(201,))
        self._pull_matches(pull, branch, candidate, base)
        print(f'Waiting for CI and protected merge at https://github.com/{REPOSITORY}/pull/{pull["number"]}. '
              'If GitHub asks for review, complete it on that page.', flush=True)
        return self._wait_for_merge(f'/pulls/{pull["number"]}', candidate, candidate_tree, base, branch,
                                    self._monotonic() + timeout)

    def enable_approval(self, main_revision, environment_id, owner_id):
        require(self._owner() == owner_id, 'The GitHub account changed after setup approval.')
        env_id = self._verify_environment(self._get(ENV_PATH), owner_id)
        require(env_id == environment_id, 'The GitHub environment changed after installation.')
        self._main_policy()
        require(self._main()[0] == main_revision, 'GitHub main changed after installation.')
        previous = self._switches(allow_enabled=True)
        if previous != 'true':
            body = {'name': APPROVAL, 'value': 'true'}
            if previous is None:
                self._call('/actions/variables', method='POST', data=body, ok=(201,))
            else:
                self._call('/actions/variables/' + APPROVAL, method='PATCH', data=body, ok=(204,))
        require(self._switches(allow_enabled=True) == 'true', 'Could not read back the frontend approval switch.')
