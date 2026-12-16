/** Locate the stock C# compiler in the installed .NET Framework. */
export function resolveWindowsCompiler(systemRoot?: string): Promise<string>;
/** Prepare the Windows Job Object bridge for this provider installation. */
export function prepareWindowsJob(data: string, source?: string): Promise<string>;
/** Read the kernel boot GUID through the verified Windows helper. */
export function readWindowsBootId(data: string): Promise<string>;
