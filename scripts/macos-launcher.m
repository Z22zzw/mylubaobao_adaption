#import <AppKit/AppKit.h>

static void showError(NSString *message) {
  [NSApp activate];
  NSAlert *alert = [[NSAlert alloc] init];
  alert.alertStyle = NSAlertStyleCritical;
  alert.messageText = @"mylubaobao 无法启动";
  alert.informativeText = message;
  [alert runModal];
}

int main(void) {
  @autoreleasepool {
    [NSApplication sharedApplication];
    [NSApp finishLaunching];
    NSURL *project = NSBundle.mainBundle.bundleURL.URLByDeletingLastPathComponent.URLByResolvingSymlinksInPath;
    NSUserDefaults *defaults = NSUserDefaults.standardUserDefaults;
    NSString *folderKey = @"SelectedProjectFolder";

    if (![[defaults stringForKey:folderKey] isEqualToString:project.path]) {
      [NSApp activate];
      NSOpenPanel *panel = [NSOpenPanel openPanel];
      panel.title = @"选择 mylubaobao 项目文件夹";
      panel.message = @"首次打开请选择包含 mylubaobao 图标的项目文件夹。";
      panel.prompt = @"打开项目";
      panel.directoryURL = project.URLByDeletingLastPathComponent;
      panel.canChooseFiles = NO;
      panel.canChooseDirectories = YES;
      panel.canCreateDirectories = NO;
      if ([panel runModal] != NSModalResponseOK) return 0;
      if (![panel.URL.URLByResolvingSymlinksInPath.path isEqualToString:project.path]) {
        showError([NSString stringWithFormat:@"请选择「%@」，也就是这个启动图标所在的文件夹。", project.lastPathComponent]);
        return 1;
      }
      [defaults setObject:project.path forKey:folderKey];
    }

    NSTask *task = [[NSTask alloc] init];
    task.executableURL = [NSURL fileURLWithPath:@"/bin/zsh"];
    task.arguments = @[@"-f", [NSBundle.mainBundle URLForResource:@"launch" withExtension:nil].path];
    NSError *error = nil;
    if (![task launchAndReturnError:&error]) {
      showError(error.localizedDescription);
      return 1;
    }
    [task waitUntilExit];
    return task.terminationStatus;
  }
}
