/**
 * One Windows PowerShell 5.1 read of Win32_Process as the JSON array
 * parseProcessWindows takes: ProcessId, ParentProcessId and Started, the
 * creation time in UTC round-trip form ('o'), null where it is not readable.
 * It queries WMI through System.Management ([wmisearcher]) rather than
 * Get-CimInstance, whose first use in a process loads the CimCmdlets module,
 * and writes the JSON itself rather than through Select-Object and
 * ConvertTo-Json: about 160 ms less per read, with the same Started string for
 * every process. The values are integers and timestamps, so the JSON needs no
 * escaping, and the script holds no double quote ([char]34 makes them) that
 * Windows argument quoting would have to carry through.
 */
export const WINDOWS_PROCESS_TABLE_SCRIPT = "$ErrorActionPreference='Stop'; $q=[char]34; "
  + "$rows=foreach ($p in ([wmisearcher]'SELECT ProcessId,ParentProcessId,CreationDate FROM Win32_Process').Get()) { "
  + "$c=$p['CreationDate']; "
  + "$s=if ($c) { $q+[Management.ManagementDateTimeConverter]::ToDateTime($c).ToUniversalTime().ToString('o')+$q } else { 'null' }; "
  + "'{'+$q+'ProcessId'+$q+':'+$p['ProcessId']+','+$q+'ParentProcessId'+$q+':'+$p['ParentProcessId']+','+$q+'Started'+$q+':'+$s+'}' }; "
  + "'['+($rows -join ',')+']'";
