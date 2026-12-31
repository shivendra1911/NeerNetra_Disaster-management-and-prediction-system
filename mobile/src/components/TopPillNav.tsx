import React from 'react';
import { View, Text, StyleSheet, TouchableOpacity } from 'react-native';
import { ShieldCheck, Wifi, Radio, AlertTriangle, ChevronLeft } from 'lucide-react-native';

export type CitizenTab = 'status' | 'mesh' | 'map' | 'directives' | 'missing';

interface TopPillNavProps {
  activeTab?: CitizenTab;
  onTabChange?: (tab: CitizenTab) => void;
  networkMode: 'ONLINE' | 'BLE_MESH' | 'OFFLINE_QUEUED';
  topInset?: number;
  phoneModel?: string;
  onOpenSidebar?: () => void;
  userName?: string;
}

const MODE_COLOR: Record<string, string> = {
  ONLINE: '#10b981',
  BLE_MESH: '#3b82f6',
  OFFLINE_QUEUED: '#f59e0b',
};

export const TopPillNav: React.FC<TopPillNavProps> = ({
  activeTab = 'status',
  onTabChange,
  networkMode,
  topInset = 0,
  phoneModel,
  onOpenSidebar,
  userName,
}) => {
  const dotColor = MODE_COLOR[networkMode] || '#10b981';
  const ModeIcon =
    networkMode === 'ONLINE' ? Wifi : networkMode === 'BLE_MESH' ? Radio : AlertTriangle;
  const isHome = activeTab === 'status';
  const userInitial = userName && userName.trim().length > 0 ? userName.trim().charAt(0).toUpperCase() : 'N';

  let screenTitle = 'NeerNetra';
  let screenSubtitle =
    userName && !userName.startsWith('Citizen [') ? userName : phoneModel || 'Safety ready';

  if (activeTab === 'map') {
    screenTitle = 'Flood Map';
    screenSubtitle = 'Safe routes';
  } else if (activeTab === 'mesh') {
    screenTitle = 'Calls & Chat';
    screenSubtitle = 'Offline nearby';
  } else if (activeTab === 'missing') {
    screenTitle = 'Missing Nearby';
    screenSubtitle = 'Safety tracker';
  } else if (activeTab === 'directives') {
    screenTitle = 'Alerts';
    screenSubtitle = 'Safety updates';
  }

  return (
    <View style={[styles.container, { paddingTop: Math.max(topInset, 12) + 4 }]}>
      <View style={styles.leftGroup}>
        {isHome ? (
          <TouchableOpacity
            style={[styles.circleBtn, styles.profileBtn]}
            onPress={onOpenSidebar}
            activeOpacity={0.75}
            accessibilityLabel="Open profile"
          >
            <View style={styles.avatarMiniBadge}>
              <Text style={styles.avatarMiniText}>{userInitial}</Text>
            </View>
          </TouchableOpacity>
        ) : (
          <TouchableOpacity
            style={styles.circleBtn}
            onPress={() => onTabChange?.('status')}
            activeOpacity={0.75}
            accessibilityLabel="Back to home"
          >
            <ChevronLeft size={24} color="#1C1F24" />
          </TouchableOpacity>
        )}
      </View>

      <View style={styles.centerBlock}>
        <View style={styles.titleRow}>
          <Text style={styles.brandTitle} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.85}>
            {screenTitle}
          </Text>
          {isHome && <ShieldCheck size={16} color="#059669" />}
        </View>
        <Text style={styles.brandSubtitle} numberOfLines={1}>
          {screenSubtitle}
        </Text>
      </View>

      <View style={styles.rightGroup}>
        <TouchableOpacity
          style={styles.circleBtn}
          onPress={() => onTabChange?.(activeTab === 'mesh' ? 'status' : 'mesh')}
          activeOpacity={0.75}
          accessibilityLabel="Connection status"
        >
          <View style={[styles.statusDot, { backgroundColor: dotColor }]} />
          <ModeIcon size={18} color={dotColor} />
        </TouchableOpacity>
      </View>
    </View>
  );
};

const styles = StyleSheet.create({
  container: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 14,
    paddingBottom: 12,
    gap: 8,
    backgroundColor: '#F8F9F5',
    borderBottomWidth: 1,
    borderBottomColor: '#EBEFE6',
  },
  leftGroup: {
    width: 44,
    alignItems: 'flex-start',
  },
  rightGroup: {
    width: 44,
    alignItems: 'flex-end',
  },
  circleBtn: {
    width: 42,
    height: 42,
    borderRadius: 21,
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: '#E6EAE0',
    alignItems: 'center',
    justifyContent: 'center',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.05,
    shadowRadius: 3,
    elevation: 1,
  },
  centerBlock: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  titleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  brandTitle: {
    fontSize: 18,
    fontWeight: '800',
    color: '#1C1F24',
    letterSpacing: -0.3,
  },
  brandSubtitle: {
    fontSize: 12.5,
    fontWeight: '600',
    color: '#5A6570',
    marginTop: 1,
  },
  statusDot: {
    position: 'absolute',
    top: 9,
    right: 9,
    width: 7,
    height: 7,
    borderRadius: 4,
  },
  profileBtn: {
    backgroundColor: '#ecfdf5',
    borderColor: '#a7f3d0',
  },
  avatarMiniBadge: {
    width: 30,
    height: 30,
    borderRadius: 15,
    backgroundColor: '#059669',
    alignItems: 'center',
    justifyContent: 'center',
  },
  avatarMiniText: {
    color: '#ffffff',
    fontSize: 14,
    fontWeight: '900',
  },
});
