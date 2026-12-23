$ErrorActionPreference = 'Stop'
if ($ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage') { exit 3 }
try { [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch { }
try {
  $folder = $env:RUNBOOKS_PATH_FOLDER
  $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($env:RUNBOOKS_PATH_KEY, $true)
  if ($null -eq $key) { throw ('HKEY_CURRENT_USER\' + $env:RUNBOOKS_PATH_KEY + ' is not there.') }
  $kind = [Microsoft.Win32.RegistryValueKind]::ExpandString
  $path = ''
  if ($key.GetValueNames() -contains 'Path') {
    $kind = $key.GetValueKind('Path')
    if (@('String', 'ExpandString') -notcontains $kind.ToString()) { throw ('Its Path is a ' + $kind.ToString() + ' value, not text.') }
    $path = $key.GetValue('Path', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
    if ($path -isnot [string]) { throw 'Its Path could not be read.' }
    if ($path.IndexOf([char]0) -ge 0) { throw 'Its Path holds a NUL character.' }
  }
  $names = { param($entry) [Environment]::ExpandEnvironmentVariables($entry).Trim().Trim([char]34).TrimEnd('\') }
  $entries = $path.Split(';')
  $others = @($entries | Where-Object { -not [string]::Equals((& $names $_), $folder.TrimEnd('\'), [StringComparison]::OrdinalIgnoreCase) })
  $new = $path
  if ($env:RUNBOOKS_PATH_ACTION -eq 'remove') { $new = $others -join ';' }
  elseif ($others.Count -eq $entries.Count) {
    if ($path -ne '' -and -not $path.EndsWith(';')) { $new = $path + ';' }
    $new = $new + $folder
  }
  if (-not [string]::Equals($new, $path, [StringComparison]::Ordinal)) {
    $again = $key.GetValue('Path', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
    if ($null -eq $again -and $key.GetValueNames() -notcontains 'Path') { $again = '' }
    if ($again -isnot [string] -or -not [string]::Equals($again, $path, [StringComparison]::Ordinal)) { throw 'Another program changed it at the same moment, so try again.' }
    $key.SetValue('Path', $new, $kind)
    try { [Environment]::SetEnvironmentVariable('RUNBOOKS_PATH_CHANGED', $null, 'User') } catch { }
  }
} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }
exit 0
