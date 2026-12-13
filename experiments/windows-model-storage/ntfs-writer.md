# Windows writer qualification (experimental, not shipped)

Build the standalone helper on native Windows with an MSVC developer shell and
Node 24. Use a disposable runner with a trusted fixed NTFS temporary directory:

```powershell
$build = New-Item -ItemType Directory -Path (Join-Path $env:TEMP ("sigilrail-" + [guid]::NewGuid()))
$writer = Join-Path $build.FullName 'ntfs-writer-qualification.exe'
cl.exe /nologo /std:c++17 /W4 /WX /EHsc /O2 /MT /GS /guard:cf "/Fo:$($build.FullName)\writer.obj" "/Fe:$writer" experiments/windows-model-storage/ntfs-writer-qualification.cpp Advapi32.lib /link /DYNAMICBASE /NXCOMPAT
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
node scripts/omnigate/windows-ntfs-writer-smoke.mjs $writer
```

The driver creates empty isolated fixtures. A fresh process opens the same
non-inheritable sentinel handle with exclusive sharing, inspects the actual
owner and protected one-principal DACL on directory and file handles, and
rejects additional grants, hard links and a junction in place of the private
directory. The driver requires a competing process to be refused while the
original writer holds the lock, terminates that writer, and checks that the
same sentinel can be reopened without recreation. The driver fails on other
platforms. The helper itself is not a storage command; do not run it inside
a real store.

This narrow test assumes trusted ancestors and a trusted test account.
It does not qualify hostile path replacement, multiple unprivileged accounts,
administrator or same-user isolation, SQLite sidecar ownership/durability,
recovery of actual data, or safe integration with the DPAPI primitive.
The Gateway must continue to reject unsupported native Windows stores.
