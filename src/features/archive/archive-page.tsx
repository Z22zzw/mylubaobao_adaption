import { useState } from 'react';
import { Tabs } from '../../components/ui/tabs.tsx';
import { useIsAdmin } from '../auth/session-role.ts';
import { StaffAccountsSettings } from '../staff/staff-accounts-settings.tsx';
import { AssignmentRecords } from './assignment-records.tsx';
import { LearnerRecords } from './learner-records.tsx';
import { MeetingRecords } from './meeting-records.tsx';
import { StudentTable } from './student-table.tsx';
import './archive-page.css';

const baseCategories = [
  {
    id: 'archive-meetings',
    label: '课堂记录'
  },
  {
    id: 'archive-staff',
    label: '常驻人员',
    adminOnly: true
  },
  {
    id: 'archive-students',
    label: '学生档案'
  },
  {
    id: 'archive-homework',
    label: '课堂作业'
  },
  {
    id: 'archive-learner',
    label: '学习生'
  }
] as const;

export default function ArchivePage({ meetingAudioBusy }: { meetingAudioBusy: boolean }) {
  const canManage = useIsAdmin();
  // 常驻人员账号仅管理员可管理：教务组看不到该分类。
  const archiveCategories = baseCategories.filter(item => !('adminOnly' in item) || !item.adminOnly || canManage);
  const [category, setCategory] = useState<string>(archiveCategories[0].id);
  const [studentsVisited, setStudentsVisited] = useState(false);
  const activeCategory = archiveCategories.some(item => item.id === category) ? category : archiveCategories[0].id;

  return (
    <>
      <header className="topbar"><h2>档案库</h2></header>
      <section className="category-page archive-page" aria-label="档案库">
        <Tabs label="档案分类" items={archiveCategories} value={activeCategory} onChange={(next) => {
          setCategory(next);
          if (next === 'archive-students') setStudentsVisited(true);
        }} />
        <div className="category-content">
          {archiveCategories.map((item) => (
            <div
              key={item.id}
              id={`${item.id}-panel`}
              role="tabpanel"
              aria-labelledby={`${item.id}-tab`}
              hidden={activeCategory !== item.id}
              tabIndex={0}
            >
              {item.id === 'archive-students' ? studentsVisited && <StudentTable />
                : activeCategory === item.id && (item.id === 'archive-meetings'
                  ? <MeetingRecords meetingAudioBusy={meetingAudioBusy} />
                  : item.id === 'archive-staff' ? <StaffAccountsSettings />
                    : item.id === 'archive-learner' ? <LearnerRecords /> : <AssignmentRecords />)}
            </div>
          ))}
        </div>
      </section>
    </>
  );
}
