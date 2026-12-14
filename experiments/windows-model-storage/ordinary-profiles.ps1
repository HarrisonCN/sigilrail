# Account provisioning only on the dedicated single-use, GitHub-hosted CI VM.
# Not an installer. Never run on developer machines, deployments or self-hosted runners.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
if ($env:RUNNER_ENVIRONMENT -cne 'github-hosted' -or $env:RUNNER_OS -cne 'Windows' -or
    $env:RUNNER_ARCH -cne 'X64' -or -not [Environment]::Is64BitProcess -or
    $env:GITHUB_ACTIONS -cne 'true' -or $env:GITHUB_RUN_ATTEMPT -cne '1' -or
    $env:GITHUB_REPOSITORY -cne 'HarrisonCN/sigilrail' -or $env:GITHUB_REPOSITORY_ID -cne '1190467787' -or
    $env:GITHUB_ACTOR_ID -cne '88879497' -or $env:GITHUB_EVENT_NAME -cne 'push' -or
    $env:GITHUB_REF -cne 'refs/heads/qual/windows-native-profile-vm-1214' -or
    $env:GITHUB_WORKFLOW_REF -cne "HarrisonCN/sigilrail/.github/workflows/qual-windows-profiles.yml@$env:GITHUB_REF") {
    throw 'Dedicated hosted workflow required.'
}
$trigger = Get-Content -LiteralPath $env:GITHUB_EVENT_PATH -Raw | ConvertFrom-Json
$head = git rev-parse HEAD
if ($LASTEXITCODE -ne 0 -or $head -cnotmatch '^[a-f0-9]{40}$' -or $trigger.before -cne $head -or
    $trigger.after -cne $env:GITHUB_SHA -or $trigger.ref -cne $env:GITHUB_REF -or $trigger.sender.id -ne 88879497 -or
    $trigger.created -or $trigger.deleted -or $trigger.forced -or $trigger.repository.fork) {
    throw 'Dedicated reviewed parent required.'
}

function New-TemporaryPassword {
    $value = [Security.SecureString]::new()
    $random = [Security.Cryptography.RandomNumberGenerator]::Create()
    $buffer = [byte[]]::new(32)
    try {
        $random.GetBytes($buffer)
        foreach ($c in 'Qf3!'.ToCharArray()) { $value.AppendChar($c) }
        $alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-'
        foreach ($v in $buffer) { $value.AppendChar($alphabet[$v -band 63]) }
        $value.MakeReadOnly()
        return $value
    } finally { [Array]::Clear($buffer, 0, $buffer.Length); $random.Dispose() }
}

# Stage below Program Files, not a writable temp dir. Never grant, repair or relax ACLs.
function Assert-ProtectedStage($Path) {
    $allowed = @('S-1-5-18', 'S-1-5-32-544', [Security.Principal.WindowsIdentity]::GetCurrent().User.Value,
        'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464')
    $item = Get-Item -LiteralPath $Path
    $acl = Get-Acl -LiteralPath $Path
    if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin $allowed) { throw 'Unexpected owner.' }
    $aces = $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
    if (!$aces.Count) { throw 'Missing access rules.' }
    foreach ($ace in $aces) {
        # Generic all/write, DELETE, WRITE_DAC/OWNER, delete child, write/append data, EA or attributes.
        if ($ace.AccessControlType -eq 'Allow' -and !($ace.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) -and
            $ace.IdentityReference.Value -notin $allowed -and ([int64]$ace.FileSystemRights -band 0x500D0156)) {
            throw 'Unexpected write grant.'
        }
    }
}

function Invoke-Profile($Account, $Task) {
    $Task.sid = $Account.User.SID.Value
    $Task.name = $Account.User.Name
    $Task.store = $store
    $request = ConvertTo-Json -InputObject $Task -Depth 6 -Compress
    if ($request.Length -gt 32000) { throw 'Oversize task.' }
    $psi = [Diagnostics.ProcessStartInfo]::new()
    $psi.WorkingDirectory = $stage
    $psi.FileName = Join-Path $stage 'node.exe'
    $psi.Arguments = 'ordinary-profile-worker.mjs'
    $psi.UseShellExecute = $false
    $psi.Domain = [Environment]::MachineName
    $psi.UserName = $Account.User.Name
    $psi.Password = $Account.Password
    $psi.LoadUserProfile = $true
    $psi.EnvironmentVariables.Clear()
    $psi.EnvironmentVariables['SystemRoot'] = $env:SystemRoot
    $psi.EnvironmentVariables['windir'] = $env:SystemRoot
    $psi.EnvironmentVariables['PATH'] = "$env:SystemRoot\System32"
    $psi.RedirectStandardInput = $psi.RedirectStandardOutput = $psi.RedirectStandardError = $true
    $p = [Diagnostics.Process]::Start($psi)
    try {
        $data = [char[]]::new(16384)
        $errors = [char[]]::new(512)
        $stdout = $p.StandardOutput.ReadBlockAsync($data, 0, $data.Length)
        $stderr = $p.StandardError.ReadBlockAsync($errors, 0, $errors.Length)
        if (!$p.StandardInput.WriteLineAsync($request).Wait(15000)) { throw 'Worker input timeout.' }
        $p.StandardInput.Close()
        if (!$p.WaitForExit(150000) -or !$stdout.Wait(5000) -or !$stderr.Wait(5000)) { throw 'Worker timeout.' }
        if ($p.ExitCode -in 10,11,12,13) { Write-Host "Profile worker rejected phase $($p.ExitCode)." }
        if ($p.ExitCode -ne 0 -or $stderr.Result -ne 0 -or $stdout.Result -ge $data.Length) { throw 'Worker failed.' }
        $response = [string]::new($data, 0, $stdout.Result) | ConvertFrom-Json
        if ($response.mode -cne $Task.mode -or $response.checks.Count -ne 2) { throw 'Bad worker result.' }
        return $response
    } finally {
        if (!$p.HasExited) { $p.Kill() }
        $p.Dispose()
    }
}

$step = 'prepare protected stage'
$stage = $null
$accounts = @()
$passwords = @()
$cleanupOk = $true
try {
    Assert-ProtectedStage $env:ProgramFiles
    $stage = (New-Item -ItemType Directory -Path (Join-Path $env:ProgramFiles ("siq-" + [guid]::NewGuid()))).FullName
    Assert-ProtectedStage $stage
    $step = 'locate preinstalled Node 24 x64'
    $versions = @(Get-ChildItem -LiteralPath (Join-Path $env:RUNNER_TOOL_CACHE 'node') -Directory |
        Where-Object { $_.Name -match '^24\.\d+\.\d+$' } | Sort-Object { [version]$_.Name } -Descending)
    if (!$versions.Count) { throw 'Missing runtime.' }
    Copy-Item -LiteralPath (Join-Path $versions[0].FullName 'x64\node.exe') -Destination $stage
    Write-Host "Hosted Node $($versions[0].Name) x64, no package installation."
    foreach ($file in 'ordinary-profile-worker.mjs','sqlite-standard-restart.mjs') {
        Copy-Item -LiteralPath (Join-Path $PSScriptRoot $file) -Destination $stage
    }
    $step = 'compile reviewed native test helpers'
    $vswhere = Join-Path ([Environment]::GetFolderPath('ProgramFilesX86')) 'Microsoft Visual Studio\Installer\vswhere.exe'
    $vs = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
    if (!$vs) { throw 'MSVC unavailable.' }
    & "$vs\Common7\Tools\Launch-VsDevShell.ps1" -Arch amd64 -HostArch amd64 -SkipAutomaticLocation
    foreach ($name in 'dpapi-key-custody','ntfs-writer-qualification') {
        $source = Join-Path $PSScriptRoot "$name.cpp"
        cl.exe /nologo /std:c++17 /W4 /WX /EHsc /O2 /MT /GS /guard:cf "/Fo:$stage\$name.obj" "/Fe:$stage\$name.exe" $source Crypt32.lib Bcrypt.lib Advapi32.lib /link /DYNAMICBASE /NXCOMPAT
        if ($LASTEXITCODE -ne 0) { throw 'Compilation failed.' }
    }
    Get-ChildItem -LiteralPath $stage -Force | ForEach-Object { Assert-ProtectedStage $_.FullName }

    $step = 'two disposable standard local accounts'
    foreach ($index in 0,1) {
        $password = New-TemporaryPassword
        $passwords += $password
        $name = 'siq' + [guid]::NewGuid().ToString('N').Substring(0,14)
        $user = New-LocalUser -Name $name -Password $password -AccountExpires ([datetime]::Now.AddMinutes(20))
        $accounts += @{ User = $user; Password = $password }
        $users = [Security.Principal.SecurityIdentifier]::new('S-1-5-32-545')
        if (!(Get-LocalGroupMember -SID $users | Where-Object { $_.SID -eq $user.SID })) {
            Add-LocalGroupMember -SID $users -Member $user
        }
    }
    if ($accounts.Count -ne 2 -or $accounts[0].User.SID -eq $accounts[1].User.SID) { throw 'Account mismatch.' }
    $store = [guid]::NewGuid().ToString('D')
    $issued = @()
    foreach ($index in 0,1) {
        $step = "ordinary profile $index creation"
        $issued += Invoke-Profile $accounts[$index] @{ mode = 'issue' }
        Write-Host "Profile $index verified: ordinary token, automatic SQLite bootstrap + two recreated journals, clean restart, both DPAPI purposes."
    }
    foreach ($index in 0,1) {
        $step = "ordinary profile $index cross-check"
        $peer = $issued[1 - $index].checks
        $result = Invoke-Profile $accounts[$index] @{ mode = 'verify'; own = $issued[$index].checks; peer = $peer }
        foreach ($p in 0,1) {
            if ($peer[$p].digest -cnotmatch '^[a-f0-9]{64}$' -or $result.checks[$p] -cne $peer[$p].digest) {
                throw 'Ciphertext handoff mismatch.'
            }
        }
        Write-Host "Profile $index re-login verified: own DPAPI reopen before/after rejection of peer's exact sealed bytes for both purposes."
    }
} catch {
    throw "Not qualified: $step."
} finally {
    foreach ($account in $accounts) {
        try { Remove-LocalUser -SID $account.User.SID -Confirm:$false } catch { $cleanupOk = $false }
    }
    foreach ($password in $passwords) { $password.Dispose() }
    if ($stage) {
        try { Remove-Item -LiteralPath $stage -Recurse -Force } catch { $cleanupOk = $false }
    }
    if (!$cleanupOk) { throw 'Fixture cleanup incomplete; not qualified.' }
}
Write-Host 'Both temporary accounts removed. Test only; not production Gateway storage.'
