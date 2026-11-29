"use client";

import {  useState, useEffect  } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { X, Menu } from 'lucide-react';
import { SIDEBAR_MENU, canAccessMenuItem, duplicateMenuEntries } from '@/config/sidebar-menu';
import { NexusLogoIcon } from '@/components/ui/NexusLogo';

interface User {
    name: string;
    role: string;
    username: string;
    permissions?: string[];
    designations?: string[];
}

export default function MobileNav() {
    const pathname = usePathname();
    const [isOpen, setIsOpen] = useState(false);
    const [user, setUser] = useState<User | null>(null);
    const [mounted, setMounted] = useState(false);
    const [expandedMenus, setExpandedMenus] = useState<string[]>([]);

    useEffect(() => {
        const timer = setTimeout(() => {
            setMounted(true);
            const storedUser = localStorage.getItem('user');
            if (storedUser) {
                try {
                    const parsedUser = JSON.parse(storedUser) as User;
                    setUser(parsedUser);
                } catch (error) {
                    console.error('Failed to parse user from localStorage', error);
                }
            }
        }, 0);
        return () => clearTimeout(timer);
    }, []);

    // Auto-expand menu if a child is active or parent matches
    useEffect(() => {
        SIDEBAR_MENU.forEach(item => {
            if (item.submenu?.some(sub => pathname === sub.path)) {
                setExpandedMenus(prev => {
                    if (!prev.includes(item.title)) return [...prev, item.title];
                    return prev;
                });
            }
        });
    }, [pathname]);

    const toggleMenu = (title: string) => {
        setExpandedMenus(prev =>
            prev.includes(title)
                ? prev.filter(t => t !== title)
                : [...prev, title]
        );
    };

    // Prevent body scroll when menu is open
    useEffect(() => {
        if (isOpen) {
            document.body.style.overflow = 'hidden';
        } else {
            document.body.style.overflow = 'unset';
        }
        return () => {
            document.body.style.overflow = 'unset';
        };
    }, [isOpen]);

    const userRole = user?.role || '';
    // a page this person already sees under another group is not listed twice
    const duplicates = duplicateMenuEntries((it, parent) => canAccessMenuItem({
        isLoggedIn: !!user,
        itemTitle: it.title,
        permissionId: parent ? (it.permissionId || parent.permissionId) : it.permissionId,
        userPermissions: user?.permissions,
        designations: user?.designations,
        module: parent ? (it.module ?? parent.module) : it.module,
        level: it.level,
        pathname: it.path,
    }));

    return (
        <>
            {/* Mobile Menu Button */}
            <button
                onClick={() => setIsOpen(!isOpen)}
                className="md:hidden p-2 rounded-lg hover:bg-slate-100 transition-colors"
                aria-label="Toggle menu"
            >
                {isOpen ? (
                    <X className="w-6 h-6 text-slate-700" />
                ) : (
                    <Menu className="w-6 h-6 text-slate-700" />
                )}
            </button>

            {/* Mobile Menu Overlay */}
            {isOpen && (
                <div
                    className="fixed inset-0 bg-black/50 z-40 md:hidden"
                    onClick={() => setIsOpen(false)}
                />
            )}

            {/* Mobile Menu Drawer */}
            <div
                className={`fixed top-0 left-0 h-full w-72 bg-sidebar text-sidebar-foreground z-50 transform transition-transform duration-300 ease-in-out md:hidden ${isOpen ? 'translate-x-0' : '-translate-x-full'
                    }`}
            >
                <div className="p-6 border-b border-white/5 bg-sidebar-dark">
                    <div className="flex items-center justify-between">
                        <Link 
                            href={userRole.startsWith('CONTRACTOR_') ? '/contractor/dashboard' : '/dashboard'} 
                            onClick={() => setIsOpen(false)}
                            className="flex items-center gap-3"
                        >
                            <NexusLogoIcon size={32} />
                            <div>
                                <h2 className="text-lg font-bold text-white tracking-wider leading-none">SLTS Nexus</h2>
                                <p className="text-[10px] text-sky-400 mt-1 uppercase tracking-widest font-medium">Workflow Management</p>
                            </div>
                        </Link>
                        <button
                            onClick={() => setIsOpen(false)}
                            className="p-2 rounded-lg hover:bg-slate-800 transition-colors"
                        >
                            <X className="w-5 h-5 text-slate-400" />
                        </button>
                    </div>
                </div>

                {/* Navigation */}
                <nav className="flex-1 px-4 py-4 space-y-1 overflow-y-auto h-[calc(100vh-180px)]">
                    <div className="px-3 py-2 text-xs font-semibold text-slate-500 uppercase tracking-widest">
                        Menu
                    </div>

                    {mounted && SIDEBAR_MENU.filter(item => canAccessMenuItem({
                        isLoggedIn: !!user,
                        itemTitle: item.title,
                        permissionId: item.permissionId,
                        userPermissions: user?.permissions,
                        designations: user?.designations,
                        module: item.module,
                        level: item.level,
                        pathname: item.path,
                    })).map((item) => {
                        const Icon = item.icon;
                        const hasSubmenu = Array.isArray(item.submenu) && item.submenu.length > 0;
                        const isExpanded = expandedMenus.includes(item.title);
                        const isParentActive = pathname === item.path || item.submenu?.some(sub => sub.path === pathname);
                        const isActive = pathname === item.path;

                        if (hasSubmenu) {
                            return (
                                <div key={`mobile-menu-${item.title}-${item.path}`} className="space-y-1">
                                    <button
                                        onClick={() => toggleMenu(item.title)}
                                        className={`w-full flex items-center justify-between px-3 py-3 text-sm font-medium rounded-lg transition-colors ${isParentActive
                                            ? 'bg-slate-800 text-white'
                                            : 'text-slate-300 hover:bg-slate-800 hover:text-white'
                                            }`}
                                    >
                                        <div className="flex items-center">
                                            {Icon ? <Icon className="w-5 h-5 mr-3" /> : <div className="w-5 h-5 mr-3" />}
                                            <span>{item.title}</span>
                                        </div>
                                        <svg className={`w-4 h-4 transition-transform ${isExpanded ? 'rotate-180' : ''}`} fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M19 9l-7 7-7-7" />
                                        </svg>
                                    </button>

                                    {isExpanded && (
                                        <div className="pl-4 space-y-1">
                                            {item.submenu!.filter(sub => !duplicates.has(sub) && canAccessMenuItem({
                                                isLoggedIn: !!user,
                                                itemTitle: sub.title,
                                                permissionId: sub.permissionId || item.permissionId,
                                                userPermissions: user?.permissions,
                                                designations: user?.designations,
                                                module: sub.module ?? item.module,
                                                level: sub.level,
                                                pathname: sub.path,
                                            })).map((sub) => {
                                                const isSubActive = pathname === sub.path;
                                                const SubIcon = sub.icon;
                                                return (
                                                    <Link
                                                        key={`mobile-sub-${sub.title}-${sub.path}`}
                                                        href={sub.path}
                                                        onClick={() => setIsOpen(false)}
                                                        className={`flex items-center px-3 py-2 text-sm font-medium rounded-lg transition-colors ${isSubActive
                                                            ? 'bg-primary text-white'
                                                            : 'text-slate-400 hover:text-white hover:bg-slate-800/50'
                                                            }`}
                                                    >
                                                        {SubIcon ? <SubIcon className="w-4 h-4 mr-2" /> : <span className="w-5 mr-3 flex justify-center text-[10px]">•</span>}
                                                        <span>{sub.title}</span>
                                                    </Link>
                                                );
                                            })}
                                        </div>
                                    )}
                                </div>
                            );
                        }

                        return (
                            <Link
                                key={`mobile-menu-${item.title}-${item.path}`}
                                href={item.path}
                                onClick={() => setIsOpen(false)}
                                className={`flex items-center px-3 py-3 text-sm font-medium rounded-lg transition-colors ${isActive
                                    ? 'bg-primary text-white'
                                    : 'text-slate-300 hover:bg-slate-800 hover:text-white'
                                    }`}
                            >
                                {Icon ? <Icon className="w-5 h-5 mr-3" /> : <div className="w-5 h-5 mr-3" />}
                                <span>{item.title}</span>
                            </Link>
                        );
                    })}
                </nav>

                {/* User Profile */}
                <Link
                    href="/profile"
                    className="p-4 border-t border-slate-800 block hover:bg-slate-800/50 transition-colors"
                >
                    <div className="flex items-center space-x-3">
                        <div className="h-10 w-10 rounded-full bg-slate-700 flex items-center justify-center text-sm font-bold text-white">
                            {user?.name?.substring(0, 2).toUpperCase() || '??'}
                        </div>
                        <div className="flex-1 min-w-0">
                            <p className="text-sm font-medium text-white truncate">{user?.name || 'User'}</p>
                            <p className="text-xs text-slate-400 truncate">{user?.role || 'Role'}</p>
                        </div>
                    </div>
                </Link>
            </div>
        </>
    );
}
